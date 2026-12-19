// Carrier synchronization: pulls (or receives) carrier records, matches them to
// CRM policies by identifiers only, normalizes status, stores every value with
// its source and timestamp, raises events and reconciles against the CRM.
import { all, get, run, tx, nowIso } from '../db/index.js';
import { adapterFor, getCarrier } from '../carriers/registry.js';
import { normalizeCarrierStatus, normalizeManualStatus, categorizeRequirement } from '../normalization/normalizer.js';
import { CANONICAL_FIELDS } from '../carriers/CarrierAdapter.js';
import { STATUS, STATUS_RANK, STATUS_LABEL, GROUPS } from '../normalization/statuses.js';
import { reconcilePolicy } from './reconcile.js';
import { emit } from '../notifications/notificationService.js';
import { audit } from '../audit/audit.js';
import { crmStageFor } from '../normalization/normalizer.js';

// canonical carrier field -> policies column
const COLUMN = {
  productName: 'product_name', policyNumber: 'policy_number', applicationNumber: 'application_number',
  submittedDate: 'app_submitted_date', issueDate: 'issue_date', effectiveDate: 'effective_date', deliveryDate: 'delivery_date',
  underwritingStatus: 'underwriting_status', underwritingClass: 'underwriting_class', decisionReason: 'decision_reason',
  cancellationReason: 'cancellation_reason', withdrawalReason: 'withdrawal_reason', actionRequired: 'action_required',
  faceAmount: 'face_amount', annualPremium: 'annual_premium', premiumStatus: 'premium_status', paidToDate: 'paid_to_date',
};

function matchPolicy(carrier, rec) {
  // A CSR portal entry is made on a specific policy record.
  if (rec.policyId) {
    const p = get('SELECT * FROM policies WHERE id = ? AND carrier_id = ?', [rec.policyId, carrier.id]);
    return p ? { policy: p } : { policy: null, reason: 'Policy not found for this carrier' };
  }
  if (rec.policyNumber) {
    const p = get('SELECT * FROM policies WHERE carrier_id = ? AND policy_number = ?', [carrier.id, rec.policyNumber]);
    if (p) return { policy: p };
  }
  // Some carriers (e.g. report files) show the application number in the policy-number column until issue.
  for (const ref of [rec.applicationNumber, rec.policyNumber]) {
    if (!ref) continue;
    const p = get('SELECT * FROM policies WHERE carrier_id = ? AND application_number = ?', [carrier.id, ref]);
    if (p) return { policy: p };
  }
  return { policy: null, reason: 'No CRM policy with this carrier policy number or application number' };
}

const EVENT_FOR_STATUS = {
  APPROVED: 'approved', ISSUED: 'issued', ISSUED_NOT_PAID: 'issued', PAID_IN_FORCE: 'paid', DECLINED: 'declined',
  CANCELED: 'canceled', WITHDRAWN: 'withdrawn', NOT_TAKEN: 'withdrawn',
};

/** Apply one canonical record to the store. Returns a summary + events to raise. */
function applyRecord(carrier, adapter, rec, retrievedAt) {
  const { policy, reason } = matchPolicy(carrier, rec);
  if (!policy) {
    run(`INSERT INTO unmatched_carrier_records(carrier_id,policy_number,application_number,insured_name,payload_json,reason)
         VALUES(?,?,?,?,?,?) ON CONFLICT(carrier_id,policy_number,application_number) DO UPDATE SET payload_json=excluded.payload_json, detected_at=datetime('now')`,
    [carrier.id, rec.policyNumber || null, rec.applicationNumber || null, `${rec.insured?.first || ''} ${rec.insured?.last || ''}`.trim(), JSON.stringify(rec), reason]);
    return { matched: false };
  }
  const caps = adapter.capabilities;
  const source = adapter.sourceLabel + (rec.feedFile ? ` (${rec.feedFile})` : rec.reportFile ? ` (${rec.reportFile})` : '');
  const asOf = rec.carrierUpdatedAt || retrievedAt;
  const sources = JSON.parse(policy.field_sources || '{}');
  const sets = {};
  const events = [];

  for (const [canon, col] of Object.entries(COLUMN)) {
    if (caps.includes(canon) && rec[canon] !== undefined) {
      sets[col] = rec[canon] ?? null;
      sources[col] = { source, asOf, retrievedAt, state: rec[canon] == null ? 'reported_empty' : 'reported' };
    } else if (!caps.includes(canon) && !adapter.manual) {
      // Carrier does not supply this field. Keep a CRM value if there is one (labelled as CRM-sourced),
      // otherwise record it as unavailable from this carrier — never as "no" or "none".
      const cur = sources[col];
      if (cur?.source === 'crm' && cur.state === 'reported') sources[col] = { ...cur, carrierNotProvided: source };
      else sources[col] = { source, asOf: retrievedAt, state: 'not_provided' };
    }
  }

  // First premium
  if (caps.includes('firstPremium')) {
    sets.first_premium_status = rec.firstPremium?.status ?? null;
    sets.first_premium_date = rec.firstPremium?.date ?? null;
    sources.first_premium_status = { source, asOf, retrievedAt, state: rec.firstPremium?.status ? 'reported' : 'reported_empty' };
    if (rec.firstPremium?.status) {
      run(`INSERT INTO payments(policy_id,kind,amount,status,paid_date,source,as_of) VALUES(?,?,?,?,?,?,?)
           ON CONFLICT(policy_id,kind,paid_date) DO UPDATE SET status=excluded.status, amount=excluded.amount, as_of=excluded.as_of`,
      [policy.id, 'initial', rec.firstPremium.amount ?? null, rec.firstPremium.status, rec.firstPremium.date ?? '', source, asOf]);
    }
  } else if (!adapter.manual) {
    sources.first_premium_status = { source, asOf: retrievedAt, state: 'not_provided' };
  }

  // Requirements (descriptions stored verbatim)
  if (caps.includes('requirements')) {
    const seen = new Set();
    for (const r of rec.requirements || []) {
      const { category, categorySource } = categorizeRequirement(carrier.code, r);
      const existing = get('SELECT * FROM requirements WHERE policy_id = ? AND IFNULL(carrier_code,\'\') = IFNULL(?,\'\') AND description = ?', [policy.id, r.code, r.description]);
      if (existing) {
        run('UPDATE requirements SET status=?, responsible=?, ordered_date=?, received_date=?, source=?, as_of=?, category=?, category_source=? WHERE id=?',
          [r.status, r.responsible, r.orderedDate, r.receivedDate, source, asOf, category, categorySource, existing.id]);
        seen.add(existing.id);
      } else {
        const id = run(`INSERT INTO requirements(policy_id,carrier_code,description,category,category_source,status,responsible,ordered_date,received_date,source,as_of)
                        VALUES(?,?,?,?,?,?,?,?,?,?,?)`, [policy.id, r.code, r.description, category, categorySource, r.status, r.responsible, r.orderedDate, r.receivedDate, source, asOf]).lastInsertRowid;
        seen.add(id);
        if (r.status === 'outstanding') events.push(['new_requirement', `New requirement: ${r.description}`, `req:${policy.id}:${r.code}:${r.description}`]);
      }
    }
    // Feeds that list only open requirements: a requirement that disappears is "no longer listed" — not assumed received.
    if (rec.requirementsAreOpenOnly) {
      for (const r of all(`SELECT id FROM requirements WHERE policy_id = ? AND status = 'outstanding' AND source LIKE ?`, [policy.id, `carrier:${carrier.code}%`])) {
        if (!seen.has(r.id)) run(`UPDATE requirements SET status='no_longer_listed', as_of=? WHERE id=?`, [asOf, r.id]);
      }
    }
  }

  // Commissions
  for (const c of caps.includes('commissions') ? rec.commissions || [] : []) {
    const dup = get('SELECT id FROM commissions WHERE policy_id=? AND amount=? AND IFNULL(statement_date,\'\')=IFNULL(?,\'\') AND IFNULL(kind,\'\')=IFNULL(?,\'\')', [policy.id, c.amount, c.statementDate, c.kind]);
    if (!dup) run('INSERT INTO commissions(policy_id,agent_id,amount,kind,statement_date,source,as_of) VALUES(?,?,?,?,?,?,?)', [policy.id, policy.agent_id, c.amount, c.kind, c.statementDate, source, asOf]);
  }

  // Verbatim carrier text, typed
  if (rec.decisionReason) run('INSERT OR IGNORE INTO carrier_notes(policy_id,note_type,text,source,as_of) VALUES(?,?,?,?,?)', [policy.id, 'official_decision', rec.decisionReason, source, asOf]);
  if (rec.cancellationReason) run('INSERT OR IGNORE INTO carrier_notes(policy_id,note_type,text,source,as_of) VALUES(?,?,?,?,?)', [policy.id, 'official_decision', rec.cancellationReason, source, asOf]);
  if (rec.withdrawalReason) run('INSERT OR IGNORE INTO carrier_notes(policy_id,note_type,text,source,as_of) VALUES(?,?,?,?,?)', [policy.id, 'official_decision', rec.withdrawalReason, source, asOf]);
  if (rec.actionRequired) run('INSERT OR IGNORE INTO carrier_notes(policy_id,note_type,text,source,as_of) VALUES(?,?,?,?,?)', [policy.id, 'requirement_note', rec.actionRequired, source, asOf]);

  // Status
  // A partial portal entry without requirements is judged against the requirements already on file.
  const reqsForStatus = adapter.manual && !caps.includes('requirements')
    ? all('SELECT status FROM requirements WHERE policy_id = ?', [policy.id]) : rec.requirements;
  const n = adapter.manual ? normalizeManualStatus({ ...rec, requirements: reqsForStatus }) : normalizeCarrierStatus(carrier.code, rec);
  const rawLabel = rec.statusRawLabel ? `${rec.statusRaw} (${rec.statusRawLabel})` : rec.statusRaw;
  sets.carrier_status_raw = rawLabel;
  sources.std_status = { source, asOf, retrievedAt, state: 'reported', raw: rawLabel, note: n.statusNote };
  sets.needs_review = n.needsReview ? 1 : 0;
  sets.review_reason = n.reviewReason;
  sets.decision_reason_source = rec.decisionReason ? source : null;
  if (n.decisionType || GROUPS.closed_unsuccessful.includes(n.status)) sets.decision_type = n.decisionType;
  else if (n.status === STATUS.APPROVED && /table|rated|substandard|flat extra/i.test(rec.underwritingClass || '')) sets.decision_type = 'rated';
  else sets.decision_type = null;

  let statusChanged = false;
  if (n.status !== STATUS.UNMAPPED) {
    if (n.status !== policy.std_status) {
      statusChanged = true;
      sets.std_status = n.status;
      sets.std_status_date = rec.statusDate || asOf;
      run('INSERT INTO status_history(policy_id,std_status,raw_status,source,status_date) VALUES(?,?,?,?,?)', [policy.id, n.status, rawLabel, source, rec.statusDate || asOf]);
      const ev = EVENT_FOR_STATUS[n.status];
      // Only announce forward movement from a previous carrier-reported state (not the first CRM->carrier switch-over noise).
      if (ev) events.push([ev, `${STATUS_LABEL[n.status]}${n.decisionType === 'postponed' ? ' (postponed)' : ''}`, `status:${policy.id}:${n.status}`]);
    }
    sets.status_basis = 'carrier';
  } else {
    events.push(['review_needed', `Unmapped carrier status "${rawLabel}"`, `unmapped:${policy.id}:${rawLabel}`]);
  }

  if (['grace_period', 'past_due'].includes(sets.premium_status) && sets.premium_status !== policy.premium_status) {
    events.push(['premium_behind', `Premium ${sets.premium_status === 'past_due' ? 'past due' : 'in grace period'}${sets.paid_to_date || policy.paid_to_date ? ` (paid to ${String(sets.paid_to_date || policy.paid_to_date).slice(0, 10)})` : ''}`, `prem:${policy.id}:${sets.premium_status}:${sets.paid_to_date || ''}`]);
  }
  sets.last_carrier_update = asOf;
  sets.last_carrier_sync = retrievedAt;
  sets.field_sources = JSON.stringify(sources);
  // Manual entries are partial: carry forward carrier values already on record for fields left blank.
  const prev = adapter.manual ? JSON.parse(policy.carrier_snapshot || '{}') : {};
  const keep = (k) => (rec[k] !== undefined ? rec[k] ?? null : prev[k] ?? null);
  sets.carrier_snapshot = JSON.stringify({
    source, retrievedAt, asOf, stdStatus: n.status === STATUS.UNMAPPED ? 'UNMAPPED' : n.status, statusRaw: rawLabel,
    policyNumber: keep('policyNumber'), issueDate: keep('issueDate'), effectiveDate: keep('effectiveDate'),
    provided: adapter.manual ? [...new Set([...(prev.provided || []), ...caps])] : caps,
    ...(adapter.manual ? { enteredBy: adapter.enteredBy, manual: true } : {}),
  });
  const cols = Object.keys(sets);
  run(`UPDATE policies SET ${cols.map((c) => `${c}=@${c}`).join(',')}, updated_at=datetime('now') WHERE id=@__id`, { ...sets, __id: policy.id });

  const opened = reconcilePolicy(policy.id);
  // Alert only on real conflicts; "CRM missing / behind" items wait in the review queue.
  for (const d of opened) if (d.kind === 'conflict') events.push(['discrepancy', `CRM and carrier disagree on ${d.field}`, `disc:${d.id}`]);
  return { matched: true, policyId: policy.id, statusChanged, events };
}

/** Optional automatic CRM organization: fill empty CRM fields / advance a CRM stage that is behind. Never overwrites conflicts. */
async function autoUpdateCrm(carrier, policyIds) {
  if (!carrier.auto_update_crm) return 0;
  const { updateCrmFields } = await import('../crm/crmService.js');
  let n = 0;
  for (const pid of policyIds) {
    const disc = all(`SELECT * FROM discrepancies WHERE policy_id = ? AND status = 'open' AND kind IN ('crm_missing','crm_behind')`, [pid]);
    if (!disc.length) continue;
    const changes = {};
    for (const d of disc) {
      if (d.field === 'status') { const stage = crmStageFor(d.carrier_value); if (stage) changes.stage = stage; }
      else changes[d.field] = d.carrier_value;
    }
    const pol = get('SELECT carrier_snapshot FROM policies WHERE id = ?', [pid]);
    const snap = JSON.parse(pol.carrier_snapshot);
    changes.carrierStatus = snap.statusRaw;
    changes.lastCarrierUpdate = snap.asOf;
    const r = await updateCrmFields({ policyId: pid, changes, actor: null, reason: `Automatic CRM update authorized for ${carrier.name} (non-conflicting values only)`, source: snap.source });
    if (r.confirmed) {
      run(`UPDATE discrepancies SET status='resolved_crm_updated', resolved_by='system:auto-crm-update', resolved_at=datetime('now'),
           resolution_note='CRM updated automatically; read-back confirmed' WHERE policy_id = ? AND status='open' AND kind IN ('crm_missing','crm_behind')`, [pid]);
      n++;
    }
  }
  return n;
}

/** Ingest records from any source (pull, webhook, upload). */
export async function ingest(carrier, adapter, records, { trigger, retrievedAt = new Date().toISOString() }) {
  const stats = { records: records.length, matched: 0, unmatched: 0, statusChanges: 0, crmAutoUpdates: 0 };
  const allEvents = [];
  const touched = [];
  tx(() => {
    for (const rec of records) {
      const r = applyRecord(carrier, adapter, rec, retrievedAt);
      if (!r.matched) { stats.unmatched++; continue; }
      stats.matched++;
      touched.push(r.policyId);
      if (r.statusChanged) stats.statusChanges++;
      for (const e of r.events) allEvents.push({ policyId: r.policyId, e });
    }
  });
  // The very first load of a carrier is a baseline: record everything, alert on nothing.
  if (trigger === 'initial') allEvents.length = 0;
  for (const { policyId, e: [type, title, key] } of allEvents) {
    const p = get(`SELECT p.*, c.first_name || ' ' || c.last_name AS client_name FROM policies p JOIN clients c ON c.id = p.client_id WHERE p.id = ?`, [policyId]);
    emit(type, { policy: p, title: `${p.client_name} — ${title}`, body: `${carrier.name} · ${p.policy_number || p.application_number}`, dedupeKey: key });
  }
  if (stats.unmatched) emit('review_needed', { title: `${stats.unmatched} ${carrier.name} record(s) could not be matched to the CRM`, body: 'Review them under Integrations › Unmatched records.', dedupeKey: `unmatched:${carrier.id}:${retrievedAt.slice(0, 10)}:${stats.unmatched}` });
  stats.crmAutoUpdates = await autoUpdateCrm(carrier, touched);
  return stats;
}

export async function syncCarrier(carrierIdOrCode, { trigger = 'schedule', full = false } = {}) {
  const carrier = getCarrier(carrierIdOrCode);
  if (!carrier) throw new Error(`Unknown carrier ${carrierIdOrCode}`);
  const adapter = adapterFor(carrier);
  const runId = run('INSERT INTO sync_runs(source,trigger,started_at) VALUES(?,?,?)', [`carrier:${carrier.code}`, trigger, nowIso()]).lastInsertRowid;
  try {
    if (!adapter.supportsPull) throw new Error(`${carrier.name} has no pull integration; upload the carrier report instead.`);
    const records = await adapter.fetchRecords({ since: full ? null : carrier.last_sync_at });
    const stats = await ingest(carrier, adapter, records, { trigger });
    run('UPDATE carriers SET last_sync_at=?, last_sync_status=?, last_sync_message=? WHERE id=?', [nowIso(), 'success', `${stats.matched} matched, ${stats.unmatched} unmatched`, carrier.id]);
    run('UPDATE sync_runs SET finished_at=?, status=?, stats_json=? WHERE id=?', [nowIso(), 'success', JSON.stringify(stats), runId]);
    audit({ actor: 'system:carrier-sync', action: 'carrier.sync', resourceType: 'carrier', resourceId: carrier.code, details: { trigger, ...stats } });
    return stats;
  } catch (e) {
    run('UPDATE carriers SET last_sync_status=?, last_sync_message=? WHERE id=?', ['failure', e.message, carrier.id]);
    run('UPDATE sync_runs SET finished_at=?, status=?, error=? WHERE id=?', [nowIso(), 'failure', e.message, runId]);
    audit({ actor: 'system:carrier-sync', action: 'carrier.sync', resourceType: 'carrier', resourceId: carrier.code, outcome: 'failure', details: { trigger, error: e.message } });
    if (e.code !== 'not_permitted') emit('sync_failure', { title: `${carrier.name} sync failed`, body: e.message, dedupeKey: `syncfail:${carrier.id}:${nowIso().slice(0, 13)}` });
    throw e;
  }
}

export async function ingestUpload(carrierIdOrCode, buffer, filename, user) {
  const carrier = getCarrier(carrierIdOrCode);
  const adapter = adapterFor(carrier);
  const runId = run('INSERT INTO sync_runs(source,trigger,started_at) VALUES(?,?,?)', [`carrier:${carrier.code}`, 'upload', nowIso()]).lastInsertRowid;
  try {
    const records = await adapter.parseUpload(buffer, filename);
    const stats = await ingest(carrier, adapter, records, { trigger: 'upload' });
    run('UPDATE carriers SET last_sync_at=?, last_sync_status=?, last_sync_message=? WHERE id=?', [nowIso(), 'success', `Report ${filename}: ${stats.matched} matched`, carrier.id]);
    run('UPDATE sync_runs SET finished_at=?, status=?, stats_json=? WHERE id=?', [nowIso(), 'success', JSON.stringify(stats), runId]);
    audit({ user, action: 'carrier.report_upload', resourceType: 'carrier', resourceId: carrier.code, details: { filename, ...stats } });
    return stats;
  } catch (e) {
    run('UPDATE sync_runs SET finished_at=?, status=?, error=? WHERE id=?', [nowIso(), 'failure', e.message, runId]);
    audit({ user, action: 'carrier.report_upload', resourceType: 'carrier', resourceId: carrier.code, outcome: 'failure', details: { filename, error: e.message } });
    throw e;
  }
}

export async function ingestWebhook(carrierCode, rawBody, headers) {
  const carrier = getCarrier(carrierCode);
  if (!carrier) throw Object.assign(new Error('Unknown carrier'), { status: 404 });
  const adapter = adapterFor(carrier);
  const records = await adapter.parseWebhook(rawBody, headers);
  const stats = await ingest(carrier, adapter, records, { trigger: 'webhook' });
  run('INSERT INTO sync_runs(source,trigger,started_at,finished_at,status,stats_json) VALUES(?,?,?,?,?,?)', [`carrier:${carrier.code}`, 'webhook', nowIso(), nowIso(), 'success', JSON.stringify(stats)]);
  audit({ actor: `system:webhook:${carrier.code}`, action: 'carrier.webhook', resourceType: 'carrier', resourceId: carrier.code, details: stats });
  return stats;
}

/**
 * Record what a person saw in a carrier's agent portal for one policy.
 * `entry` holds only the fields they filled in, plus statusRaw (portal wording) and stdStatus.
 */
export async function ingestPortalEntry(policyId, entry, { enteredBy, trigger = 'manual', via = 'portal' } = {}) {
  const policy = get('SELECT * FROM policies WHERE id = ?', [policyId]);
  if (!policy) throw Object.assign(new Error('Policy not found'), { status: 404 });
  const carrier = getCarrier(policy.carrier_id);
  const base = adapterFor(carrier);
  if (!base.manual) throw Object.assign(new Error(`${carrier.name} is connected by ${carrier.integration_type}; portal entries are only for carriers without a data connection.`), { status: 400 });
  const fields = Object.keys(CANONICAL_FIELDS).filter((k) => entry[k] !== undefined);
  if (!fields.includes('statusRaw')) fields.push('statusRaw');
  const adapter = base.forEntry(fields, enteredBy, via);
  // For a portal check the "retrieved" time is when the person looked at the portal.
  const checkedAt = entry.checkedAt || new Date().toISOString();
  const { checkedAt: _c, ...fieldsOnly } = entry;
  const rec = { ...fieldsOnly, policyId, carrierUpdatedAt: checkedAt };
  const stats = await ingest(carrier, adapter, [rec], { trigger, retrievedAt: checkedAt });
  const msg = via === 'email' ? `Carrier email${enteredBy ? ` confirmed by ${enteredBy}` : ' read automatically'}` : via === 'report' ? `Report uploaded by ${enteredBy}` : `Portal check-in by ${enteredBy}`;
  run('UPDATE carriers SET last_sync_at=?, last_sync_status=?, last_sync_message=? WHERE id=?', [nowIso(), 'success', msg, carrier.id]);
  return stats;
}

export { STATUS_RANK };
