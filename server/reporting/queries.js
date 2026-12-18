// Reporting & analytics engine. The ONLY data path for policies used by the
// UI and the AI layer; every function takes the requesting user and applies
// their data scope in SQL.
import { all, get, getSettingInt } from '../db/index.js';
import { scopeSql, can, canSeeAgent, visibleAgentIds } from '../auth/rbac.js';
import { decrypt, blindIndex } from '../security/crypto.js';
import { STATUS_LABEL, GROUPS, DECISION_LABEL, REQUIREMENT_CATEGORY_LABEL, isStatus } from '../normalization/statuses.js';
import { outstandingIssue, suggestedNextActions, interpretation, daysSince, paymentStatus } from './nextActions.js';
import { capabilityMatrix } from '../carriers/registry.js';
import { CANONICAL_FIELDS } from '../carriers/CarrierAdapter.js';

// ---- dates -----------------------------------------------------------------
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export function resolveDateRange(range = 'all', from, to) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  switch (range) {
    case 'today': return { from: ymd(today), to: ymd(today), label: 'Today' };
    case 'this_week': { const s = new Date(today); s.setDate(s.getDate() - ((s.getDay() + 6) % 7)); return { from: ymd(s), to: ymd(today), label: 'This week' }; }
    case 'last_7_days': { const s = new Date(today); s.setDate(s.getDate() - 6); return { from: ymd(s), to: ymd(today), label: 'Last 7 days' }; }
    case 'this_month': return { from: ymd(new Date(today.getFullYear(), today.getMonth(), 1)), to: ymd(today), label: 'This month' };
    case 'last_month': return { from: ymd(new Date(today.getFullYear(), today.getMonth() - 1, 1)), to: ymd(new Date(today.getFullYear(), today.getMonth(), 0)), label: 'Last month' };
    case 'last_30_days': { const s = new Date(today); s.setDate(s.getDate() - 29); return { from: ymd(s), to: ymd(today), label: 'Last 30 days' }; }
    case 'this_year': return { from: `${today.getFullYear()}-01-01`, to: ymd(today), label: 'This year' };
    case 'custom': {
      // Strict validation: these values end up in SQL date comparisons.
      for (const v of [from, to]) if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw Object.assign(new Error('Dates must be YYYY-MM-DD'), { status: 400 });
      return { from: from || '0000-01-01', to: to || ymd(today), label: `${from || '…'} to ${to || 'today'}` };
    }
    default: return { from: null, to: null, label: 'All time' };
  }
}
const inRange = (col, r, params) => {
  if (!r?.from) return '';
  params.push(r.from, r.to);
  return ` AND substr(${col},1,10) BETWEEN ? AND ?`;
};

// ---- base select -----------------------------------------------------------
const BASE = `
  SELECT p.*, c.first_name, c.last_name, c.first_name || ' ' || c.last_name AS client_name,
         a.name AS agent_name, ca.name AS carrier_name, ca.code AS carrier_code, ca.integration_type,
         (SELECT COUNT(*) FROM requirements r WHERE r.policy_id = p.id AND r.status = 'outstanding') AS open_req_count,
         (SELECT COUNT(*) FROM discrepancies d WHERE d.policy_id = p.id AND d.status = 'open') AS open_disc_count
  FROM policies p
  JOIN clients c ON c.id = p.client_id
  JOIN carriers ca ON ca.id = p.carrier_id
  LEFT JOIN agents a ON a.id = p.agent_id`;

function statusesFor(f) {
  let s = [];
  if (f.group && GROUPS[f.group]) s.push(...GROUPS[f.group]);
  if (f.statuses?.length) s.push(...f.statuses.filter(isStatus));
  return [...new Set(s)];
}

/**
 * filters: { group, statuses[], agentIds[], agentName, carrierIds[], carrierName, clientName, policyNumber, q,
 *   submittedRange{range,from,to}, statusRange, issuedRange, pendingMoreThanDays, hasOutstandingRequirements,
 *   requirementCategory, decisionTypes[], notUpdatedDays, needsReview, hasDiscrepancy, limit, sort }
 */
export function searchPolicies(user, f = {}) {
  const scope = scopeSql(user);
  const params = [...scope.params];
  let where = ` WHERE ${scope.sql}`;
  const st = statusesFor(f);
  if (st.length) { where += ` AND p.std_status IN (${st.map(() => '?').join(',')})`; params.push(...st); }
  if (f.agentIds?.length) { where += ` AND p.agent_id IN (${f.agentIds.map(() => '?').join(',')})`; params.push(...f.agentIds); }
  if (f.agentName) { where += ' AND a.name LIKE ?'; params.push(`%${f.agentName}%`); }
  if (f.carrierIds?.length) { where += ` AND p.carrier_id IN (${f.carrierIds.map(() => '?').join(',')})`; params.push(...f.carrierIds); }
  if (f.carrierName) { where += ' AND (ca.name LIKE ? OR ca.code = ?)'; params.push(`%${f.carrierName}%`, String(f.carrierName).toUpperCase()); }
  if (f.clientName) {
    const parts = String(f.clientName).trim().split(/\s+/);
    for (const part of parts) { where += ' AND (c.first_name LIKE ? OR c.last_name LIKE ?)'; params.push(`${part}%`, `${part}%`); }
  }
  if (f.policyNumber) { where += ' AND (p.policy_number = ? OR p.application_number = ?)'; params.push(f.policyNumber, f.policyNumber); }
  if (f.q) {
    const term = String(f.q).trim();
    // Email and phone are encrypted at rest, so they are matched exactly through their blind index.
    if (/@/.test(term)) { where += ' AND c.email_idx = ?'; params.push(blindIndex('email', term)); }
    else if (/^[\d\s()+.-]{7,}$/.test(term) && /\d{7,}/.test(term.replace(/\D/g, ''))) { where += ' AND c.phone_idx = ?'; params.push(blindIndex('phone', term)); }
    else {
      // Every word must match something: "Karen Wells", "Wells SML", "Mike pending" style lookups.
      for (const w of term.split(/\s+/).slice(0, 6)) {
        where += ' AND (c.first_name LIKE ? OR c.last_name LIKE ? OR p.policy_number LIKE ? OR p.application_number LIKE ? OR a.name LIKE ? OR ca.name LIKE ? OR ca.code = ?)';
        params.push(`${w}%`, `${w}%`, `%${w}%`, `%${w}%`, `%${w}%`, `%${w}%`, w.toUpperCase());
      }
    }
  }
  if (f.submittedRange) where += inRange('p.app_submitted_date', resolveDateRange(f.submittedRange.range, f.submittedRange.from, f.submittedRange.to), params);
  if (f.statusRange) where += inRange('p.std_status_date', resolveDateRange(f.statusRange.range, f.statusRange.from, f.statusRange.to), params);
  if (f.issuedRange) where += inRange('p.issue_date', resolveDateRange(f.issuedRange.range, f.issuedRange.from, f.issuedRange.to), params);
  if (f.pendingMoreThanDays != null) {
    where += ` AND p.std_status IN (${GROUPS.pending.map(() => '?').join(',')}) AND julianday('now') - julianday(p.app_submitted_date) > ?`;
    params.push(...GROUPS.pending, Number(f.pendingMoreThanDays));
  }
  if (f.hasOutstandingRequirements) where += ` AND EXISTS (SELECT 1 FROM requirements r WHERE r.policy_id = p.id AND r.status = 'outstanding')`;
  if (f.requirementCategory) { where += ` AND EXISTS (SELECT 1 FROM requirements r WHERE r.policy_id = p.id AND r.status = 'outstanding' AND r.category = ?)`; params.push(f.requirementCategory); }
  if (f.decisionTypes?.length) { where += ` AND p.decision_type IN (${f.decisionTypes.map(() => '?').join(',')})`; params.push(...f.decisionTypes); }
  if (f.notUpdatedDays != null) {
    where += ` AND p.std_status NOT IN ('PAID_IN_FORCE','DECLINED','CANCELED','WITHDRAWN','NOT_TAKEN')
               AND julianday('now') - julianday(MAX(IFNULL(p.last_carrier_update,'0000'), IFNULL(p.last_crm_update,'0000'))) > ?`;
    params.push(Number(f.notUpdatedDays));
  }
  if (f.portalCheckDays != null) {
    // Open cases a CSR should re-check on the carrier portal: never checked, or last checked too long ago.
    const open = [...GROUPS.pending, 'ISSUED', 'ISSUED_NOT_PAID'];
    where += ` AND p.std_status IN (${open.map(() => '?').join(',')}) AND (p.last_carrier_sync IS NULL OR julianday('now') - julianday(p.last_carrier_sync) > ?)`;
    params.push(...open, Number(f.portalCheckDays));
  }
  if (f.paymentStatus) {
    const ps = { behind: "p.premium_status IN ('grace_period','past_due')", current: "p.premium_status = 'current'", grace_period: "p.premium_status = 'grace_period'",
      past_due: "p.premium_status = 'past_due'", lapsed: "p.premium_status = 'lapsed'", first_not_received: "p.premium_status IS NULL AND p.first_premium_status = 'not_received'",
      first_received: "p.premium_status IS NULL AND p.first_premium_status = 'received'",
      unknown: "p.premium_status IS NULL AND p.first_premium_status IS NULL AND p.std_status IN ('ISSUED','ISSUED_NOT_PAID','PAID_IN_FORCE','CANCELED','NOT_TAKEN')" }[f.paymentStatus];
    if (ps) where += ` AND ${ps}`;
  }
  if (f.needsReview) where += ' AND p.needs_review = 1';
  if (f.hasDiscrepancy) where += ` AND EXISTS (SELECT 1 FROM discrepancies d WHERE d.policy_id = p.id AND d.status = 'open')`;
  const sort = { status_date: 'p.std_status_date DESC', submitted: 'p.app_submitted_date ASC', client: 'c.last_name, c.first_name', agent: 'a.name', premium: 'p.annual_premium DESC' }[f.sort] || 'p.std_status_date DESC';
  const limit = Math.min(Number(f.limit) || 200, 1000);
  const total = get(`SELECT COUNT(*) n FROM (${BASE}${where})`, params).n;
  const rows = all(`${BASE}${where} ORDER BY ${sort} LIMIT ${limit}`, params);
  return { total, rows: rows.map((p) => toRow(p)), truncated: total > rows.length };
}

const reqsFor = (policyId) => all('SELECT * FROM requirements WHERE policy_id = ? ORDER BY status = \'outstanding\' DESC, ordered_date', [policyId]);

function toRow(p) {
  const reqs = reqsFor(p.id);
  const sources = JSON.parse(p.field_sources || '{}');
  return {
    id: p.id,
    client: p.client_name,
    agent: p.agent_name || 'Unassigned',
    agentId: p.agent_id,
    carrier: p.carrier_name,
    carrierCode: p.carrier_code,
    policyNumber: p.policy_number,
    applicationNumber: p.application_number,
    product: p.product_name,
    status: p.std_status,
    statusLabel: STATUS_LABEL[p.std_status] + (p.decision_type === 'postponed' ? ' (Postponed)' : p.decision_type === 'rated' ? ' (Rated)' : ''),
    carrierStatus: p.carrier_status_raw,
    statusDate: p.std_status_date ? p.std_status_date.slice(0, 10) : null,
    statusSource: p.status_basis === 'carrier' ? sources.std_status?.source : 'crm',
    submitted: p.app_submitted_date,
    daysPending: GROUPS.pending.includes(p.std_status) ? daysSince(p.app_submitted_date) : null,
    outstandingIssue: outstandingIssue(p, reqs, p.open_disc_count),
    nextAction: suggestedNextActions(p, reqs, { openDiscrepancies: p.open_disc_count })[0] || null,
    openRequirements: p.open_req_count,
    openDiscrepancies: p.open_disc_count,
    needsReview: !!p.needs_review,
    annualPremium: p.annual_premium,
    faceAmount: p.face_amount,
    lastCarrierUpdate: p.last_carrier_update,
    lastCrmUpdate: p.last_crm_update,
    lastPortalCheck: p.last_carrier_sync,
    paymentStatus: paymentStatus(p).label,
    paymentKey: paymentStatus(p).key,
  };
}

/** Find policies from a loose reference (policy/app number or client name) within scope. */
export function findPolicies(user, ref, extra = {}) {
  const exact = searchPolicies(user, { ...extra, policyNumber: ref, limit: 10 });
  if (exact.total) return exact.rows;
  return searchPolicies(user, { ...extra, clientName: ref, limit: 25 }).rows;
}

/** Field with provenance: { value, source, asOf, state } */
function withSource(p, sources, col, label) {
  const s = sources[col] || {};
  let state = s.state || (p[col] == null ? 'unknown' : 'reported');
  return { label, value: p[col] ?? null, source: s.source || null, asOf: s.asOf || null, state, carrierNotProvided: s.carrierNotProvided || null };
}

export function getPolicyDetail(user, policyId, { includeContact = false } = {}) {
  const scope = scopeSql(user);
  const p = get(`${BASE} WHERE p.id = ? AND ${scope.sql}`, [policyId, ...scope.params]);
  if (!p) return null;
  const sources = JSON.parse(p.field_sources || '{}');
  const reqs = reqsFor(p.id);
  const notes = all('SELECT * FROM carrier_notes WHERE policy_id = ? ORDER BY as_of DESC', [p.id]);
  const disc = all(`SELECT * FROM discrepancies WHERE policy_id = ? ORDER BY status = 'open' DESC, detected_at DESC`, [p.id]);
  const fields = [
    ['policy_number', 'Policy number'], ['application_number', 'Application number'], ['product_name', 'Product'],
    ['face_amount', 'Face amount'], ['annual_premium', 'Annual premium'], ['app_submitted_date', 'Application submitted'],
    ['issue_date', 'Issue date'], ['effective_date', 'Effective date'], ['delivery_date', 'Delivery date'],
    ['first_premium_status', 'First premium'], ['premium_status', 'Ongoing premium status'], ['paid_to_date', 'Paid-to date'], ['underwriting_status', 'Underwriting status'], ['underwriting_class', 'Underwriting class'],
    ['decision_reason', 'Decline / non-issue reason'], ['cancellation_reason', 'Cancellation reason'], ['withdrawal_reason', 'Withdrawal reason'],
    ['action_required', 'Action required (carrier)'],
  ].map(([col, label]) => ({ key: col, ...withSource(p, sources, col, label) }));
  let contact = null;
  if (includeContact && can(user, 'clients.contact.read')) {
    const c = get('SELECT * FROM clients WHERE id = ?', [p.client_id]);
    contact = { email: decrypt(c.email_enc), phone: decrypt(c.phone_enc), dob: decrypt(c.dob_enc), state: c.state };
  }
  const openDisc = disc.filter((d) => d.status === 'open').length;
  const reqOut = reqs.filter((r) => r.status === 'outstanding');
  return {
    id: p.id,
    crmRecordId: p.crm_record_id,
    client: p.client_name,
    clientId: p.client_id,
    contact,
    agent: p.agent_name,
    agentId: p.agent_id,
    carrier: p.carrier_name,
    carrierCode: p.carrier_code,
    integrationType: p.integration_type,
    status: {
      std: p.std_status, label: STATUS_LABEL[p.std_status], date: p.std_status_date, basis: p.status_basis,
      carrierRaw: p.carrier_status_raw, crmRaw: p.crm_status_raw, source: sources.std_status?.source || 'crm',
      asOf: sources.std_status?.asOf || p.last_crm_update, note: sources.std_status?.note || null,
    },
    payment: paymentStatus(p),
    decision: p.decision_type ? { type: p.decision_type, label: DECISION_LABEL[p.decision_type] } : null,
    needsReview: !!p.needs_review, reviewReason: p.review_reason,
    fields,
    // Four kinds of statement, kept apart on purpose:
    officialCarrierDecision: notes.filter((n) => n.note_type === 'official_decision').map((n) => ({ text: n.text, source: n.source, asOf: n.as_of })),
    carrierRequirements: reqs.map((r) => ({ id: r.id, code: r.carrier_code, description: r.description, category: r.category,
      categoryLabel: REQUIREMENT_CATEGORY_LABEL[r.category], categorySource: r.category_source, status: r.status, responsible: r.responsible,
      orderedDate: r.ordered_date, receivedDate: r.received_date, daysOutstanding: r.status === 'outstanding' ? daysSince(r.ordered_date) : null, source: r.source, asOf: r.as_of })),
    carrierActionNotes: notes.filter((n) => n.note_type === 'requirement_note').map((n) => ({ text: n.text, source: n.source, asOf: n.as_of })),
    aiInterpretation: interpretation(p, reqs),
    suggestedNextActions: suggestedNextActions(p, reqs, { openDiscrepancies: openDisc }),
    outstandingIssue: outstandingIssue(p, reqs, openDisc),
    outstandingRequirementCount: reqOut.length,
    history: all('SELECT std_status, raw_status, source, status_date, recorded_at FROM status_history WHERE policy_id = ? ORDER BY recorded_at DESC, id DESC', [p.id])
      .map((h) => ({ ...h, label: STATUS_LABEL[h.std_status] })),
    payments: all('SELECT kind, amount, status, paid_date, source, as_of FROM payments WHERE policy_id = ?', [p.id]),
    commissions: can(user, 'commissions.read') ? all('SELECT amount, kind, statement_date, source, as_of FROM commissions WHERE policy_id = ?', [p.id]) : null,
    discrepancies: disc,
    crmSnapshot: JSON.parse(p.crm_snapshot || '{}'),
    carrierSnapshot: JSON.parse(p.carrier_snapshot || '{}'),
    lastCarrierUpdate: p.last_carrier_update, lastCarrierSync: p.last_carrier_sync, lastCrmUpdate: p.last_crm_update,
  };
}

export function searchClients(user, q) {
  const scope = scopeSql(user, 'c');
  const term = String(q || '').trim();
  if (!term) return [];
  const params = [...scope.params];
  let where = ` WHERE ${scope.sql}`;
  if (/@/.test(term)) { where += ' AND c.email_idx = ?'; params.push(blindIndex('email', term)); }
  else if (/^[\d\s()+.-]{7,}$/.test(term)) { where += ' AND c.phone_idx = ?'; params.push(blindIndex('phone', term)); }
  else {
    where += ` AND (c.first_name LIKE ? OR c.last_name LIKE ? OR (c.first_name || ' ' || c.last_name) LIKE ?
               OR EXISTS (SELECT 1 FROM policies p2 WHERE p2.client_id = c.id AND (p2.policy_number = ? OR p2.application_number = ?)))`;
    params.push(`${term}%`, `${term}%`, `%${term}%`, term, term);
  }
  return all(`SELECT c.id, c.first_name || ' ' || c.last_name AS name, c.state, a.name AS agent,
                (SELECT COUNT(*) FROM policies p WHERE p.client_id = c.id) AS policies
              FROM clients c LEFT JOIN agents a ON a.id = c.agent_id ${where} ORDER BY c.last_name LIMIT 25`, params);
}

// ---- dashboard / analytics -------------------------------------------------
function scopedFilters(user, f) {
  const out = {};
  if (f.agentId) { if (!canSeeAgent(user, f.agentId)) throw Object.assign(new Error('Not permitted for that agent'), { status: 403 }); out.agentIds = [f.agentId]; }
  if (f.carrierId) out.carrierIds = [f.carrierId];
  return out;
}

export function overview(user, { range = 'this_month', from, to, agentId, carrierId } = {}) {
  const r = resolveDateRange(range, from, to);
  const base = scopedFilters(user, { agentId, carrierId });
  const rng = r.from ? { range, from, to } : undefined;
  const count = (f) => searchPolicies(user, { ...base, ...f, limit: 1 }).total;
  const premium = (f) => searchPolicies(user, { ...base, ...f, limit: 1000 }).rows.reduce((s, x) => s + (x.annualPremium || 0), 0);
  return {
    range: r,
    // Period metrics count events that happened inside the date range.
    submitted: count({ group: 'submitted', submittedRange: rng }),
    issued: count({ group: 'issued', issuedRange: rng }),
    paid: count({ group: 'paid', statusRange: rng }),
    declined: count({ statuses: ['DECLINED'], statusRange: rng }),
    canceled: count({ statuses: ['CANCELED'], statusRange: rng }),
    withdrawn: count({ statuses: ['WITHDRAWN', 'NOT_TAKEN'], statusRange: rng }),
    issuedPremium: premium({ group: 'issued', issuedRange: rng }),
    // Point-in-time metrics describe the book right now.
    pendingNow: count({ group: 'pending' }),
    issuedUnpaidNow: count({ statuses: ['ISSUED_NOT_PAID'] }),
    issuedPaymentUnknownNow: count({ statuses: ['ISSUED'] }),
    outstandingRequirementsNow: count({ hasOutstandingRequirements: true, group: 'pending' }),
    pendingOverThresholdNow: count({ pendingMoreThanDays: getSettingInt('pending_alert_days') }),
    awaitingFollowUpNow: count({ notUpdatedDays: getSettingInt('stale_record_days') }),
    discrepanciesNow: count({ hasDiscrepancy: true }),
    needsReviewNow: count({ needsReview: true }),
    premiumBehindNow: count({ paymentStatus: 'behind' }),
    portalCheckDueNow: count({ portalCheckDays: getSettingInt('portal_check_days') }),
    thresholds: { portalCheckDays: getSettingInt('portal_check_days'), pendingDays: getSettingInt('pending_alert_days'), staleDays: getSettingInt('stale_record_days'), unpaidDays: getSettingInt('unpaid_alert_days') },
  };
}

export function productionBy(user, dim, { range = 'this_month', from, to, agentId, carrierId } = {}) {
  const r = resolveDateRange(range, from, to);
  const scope = scopeSql(user);
  const params = [...scope.params];
  let where = `WHERE ${scope.sql}`;
  if (agentId) { if (!canSeeAgent(user, agentId)) throw Object.assign(new Error('Not permitted'), { status: 403 }); where += ' AND p.agent_id = ?'; params.push(agentId); }
  if (carrierId) { where += ' AND p.carrier_id = ?'; params.push(carrierId); }
  const key = dim === 'carrier' ? 'ca.name' : "IFNULL(a.name,'Unassigned')";
  const subR = r.from ? `AND substr(p.app_submitted_date,1,10) BETWEEN '${r.from}' AND '${r.to}'` : '';
  const issR = r.from ? `AND substr(p.issue_date,1,10) BETWEEN '${r.from}' AND '${r.to}'` : '';
  const stR = r.from ? `AND substr(p.std_status_date,1,10) BETWEEN '${r.from}' AND '${r.to}'` : '';
  const rows = all(`
    SELECT ${key} AS name,
      SUM(CASE WHEN p.std_status IN (${GROUPS.submitted.map((s) => `'${s}'`).join(',')}) ${subR} THEN 1 ELSE 0 END) AS submitted,
      SUM(CASE WHEN p.std_status IN (${GROUPS.pending.map((s) => `'${s}'`).join(',')}) THEN 1 ELSE 0 END) AS pending_now,
      SUM(CASE WHEN p.std_status IN (${GROUPS.issued.map((s) => `'${s}'`).join(',')}) ${issR} THEN 1 ELSE 0 END) AS issued,
      SUM(CASE WHEN p.std_status IN (${GROUPS.issued.map((s) => `'${s}'`).join(',')}) ${issR} THEN IFNULL(p.annual_premium,0) ELSE 0 END) AS issued_premium,
      SUM(CASE WHEN p.std_status = 'PAID_IN_FORCE' ${stR} THEN 1 ELSE 0 END) AS paid,
      SUM(CASE WHEN p.std_status = 'ISSUED_NOT_PAID' THEN 1 ELSE 0 END) AS unpaid_now,
      SUM(CASE WHEN p.std_status = 'DECLINED' ${stR} THEN 1 ELSE 0 END) AS declined,
      SUM(CASE WHEN p.std_status = 'CANCELED' ${stR} THEN 1 ELSE 0 END) AS canceled
    FROM policies p JOIN carriers ca ON ca.id = p.carrier_id LEFT JOIN agents a ON a.id = p.agent_id
    ${where} GROUP BY ${key} ORDER BY issued_premium DESC, pending_now DESC`, params);
  let commissions = null;
  if (dim === 'agent' && can(user, 'commissions.read')) {
    const cr = all(`SELECT IFNULL(a.name,'Unassigned') AS name, SUM(cm.amount) AS amount FROM commissions cm
                    JOIN policies p ON p.id = cm.policy_id LEFT JOIN agents a ON a.id = p.agent_id
                    ${where} ${r.from ? `AND substr(cm.statement_date,1,10) BETWEEN '${r.from}' AND '${r.to}'` : ''} GROUP BY 1`, params);
    commissions = Object.fromEntries(cr.map((x) => [x.name, x.amount]));
  }
  return { range: r, dimension: dim, rows: rows.map((x) => ({ ...x, commissions: commissions ? commissions[x.name] ?? 0 : undefined })), commissionsAvailable: !!commissions };
}

/** Unsuccessful or delayed applications with the carrier's own reasons (spec section 7). */
export function problemApplications(user, { kind = 'all', range, agentId, carrierId, limit = 200 } = {}) {
  const base = { ...scopedFilters(user, { agentId, carrierId }), limit };
  // The "all" attention list only includes recently closed cases; older ones are history, not work.
  const stRange = range ? { range } : kind === 'all' ? { range: 'last_30_days' } : undefined;
  const sets = {
    declined: { statuses: ['DECLINED'], decisionTypes: ['declined'], statusRange: stRange },
    postponed: { statuses: ['DECLINED'], decisionTypes: ['postponed'], statusRange: stRange },
    rated: { decisionTypes: ['rated'], group: 'pending' },
    withdrawn: { statuses: ['WITHDRAWN', 'NOT_TAKEN'], statusRange: stRange },
    requirements: { group: 'pending', hasOutstandingRequirements: true },
    aps: { group: 'pending', requirementCategory: 'aps' },
    medical_records: { group: 'pending', requirementCategory: 'medical_records' },
    financial: { group: 'pending', requirementCategory: 'financial' },
    signature: { group: 'pending', requirementCategory: 'signature' },
    initial_premium: { requirementCategory: 'initial_premium' },
    unpaid: { statuses: ['ISSUED_NOT_PAID'] },
    premium_behind: { paymentStatus: 'behind' },
    stalled: { pendingMoreThanDays: getSettingInt('pending_alert_days') },
  };
  const kinds = kind === 'all' ? ['declined', 'postponed', 'withdrawn', 'requirements', 'unpaid', 'premium_behind', 'stalled', 'rated'] : [kind];
  const seen = new Map();
  for (const k of kinds) {
    if (!sets[k]) continue;
    for (const r of searchPolicies(user, { ...base, ...sets[k] }).rows) {
      if (!seen.has(r.id)) seen.set(r.id, { ...r, problem: [] });
      seen.get(r.id).problem.push(k);
    }
  }
  return [...seen.values()].map((r) => {
    const d = getPolicyDetail(user, r.id);
    return {
      id: r.id, client: r.client, carrier: r.carrier, agent: r.agent, applicationDate: r.submitted, status: r.statusLabel,
      problem: r.problem,
      officialCarrierReason: d.officialCarrierDecision.map((x) => x.text).join(' ') || null,
      officialReasonAvailable: d.officialCarrierDecision.length > 0,
      outstandingRequirements: d.carrierRequirements.filter((x) => x.status === 'outstanding').map((x) => x.description),
      suggestedNextStep: d.suggestedNextActions[0] || null,
      latestCarrierUpdate: d.lastCarrierUpdate,
      source: d.status.source,
      policyNumber: r.policyNumber || r.applicationNumber,
      paymentStatus: r.paymentStatus,
    };
  });
}

export function listDiscrepancies(user, { status = 'open' } = {}) {
  const scope = scopeSql(user);
  return all(`SELECT d.*, c.first_name || ' ' || c.last_name AS client, a.name AS agent, ca.name AS carrier, p.policy_number, p.application_number
              FROM discrepancies d JOIN policies p ON p.id = d.policy_id JOIN clients c ON c.id = p.client_id
              JOIN carriers ca ON ca.id = p.carrier_id LEFT JOIN agents a ON a.id = p.agent_id
              WHERE ${scope.sql} AND (? = 'all' OR d.status = ?) ORDER BY d.detected_at DESC LIMIT 500`, [...scope.params, status, status]);
}

export function visibleAgents(user) {
  const ids = visibleAgentIds(user);
  if (ids === null) return all('SELECT id, name FROM agents ORDER BY name');
  if (!ids.length) return [];
  return all(`SELECT id, name FROM agents WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY name`, ids);
}

export function fieldAvailability() {
  return { fields: CANONICAL_FIELDS, carriers: capabilityMatrix() };
}

/** Open cases due for a carrier-portal check, grouped by carrier, oldest check first. */
export function portalChecksDue(user, { days } = {}) {
  const d = Number.isFinite(Number(days)) && days !== undefined ? Number(days) : getSettingInt('portal_check_days');
  const { rows, total } = searchPolicies(user, { portalCheckDays: d, limit: 1000 });
  const age = (r) => (r.lastPortalCheck ? daysSince(r.lastPortalCheck) : Infinity);
  rows.sort((a, b) => age(b) - age(a));
  const byCarrier = new Map();
  for (const r of rows) {
    if (!byCarrier.has(r.carrier)) byCarrier.set(r.carrier, { carrier: r.carrier, carrierCode: r.carrierCode, rows: [] });
    byCarrier.get(r.carrier).rows.push({ ...r, daysSinceCheck: r.lastPortalCheck ? daysSince(r.lastPortalCheck) : null });
  }
  const groups = [...byCarrier.values()].sort((a, b) => b.rows.length - a.rows.length || a.carrier.localeCompare(b.carrier));
  return { days: d, total, groups };
}
