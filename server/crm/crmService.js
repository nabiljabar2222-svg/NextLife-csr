// CRM integration service: pulls CRM records into the operational store and
// performs audited, read-back-verified updates to the CRM.
import crypto from 'node:crypto';
import { all, get, run, tx, nowIso, getSetting } from '../db/index.js';
import { getSecret } from '../security/vault.js';
import { encrypt, blindIndex } from '../security/crypto.js';
import { audit } from '../audit/audit.js';
import RestCrmAdapter, { CrmError } from './adapters/restCrm.js';
import { crmAuth, crmSyncAllowed, crmMode } from './connection.js';
import { normalizeCrmStatus } from '../normalization/normalizer.js';
import { STATUS } from '../normalization/statuses.js';
import { reconcilePolicy } from '../sync/reconcile.js';

let adapter = null;
export function crm() {
  if (!adapter) {
    adapter = new RestCrmAdapter({
      baseUrl: getSetting('crm_base_url'),
      token: getSecret('crm.api_token'),
      authHeader: crmAuth().header,
      authPrefix: crmAuth().prefix,
      recordUrlTemplate: getSetting('crm_record_url_template') || '#',
    });
  }
  return adapter;
}
export function resetCrmAdapter() { adapter = null; }

const NOT_MAPPED = 'PolicyTek is connected, but reading and updating its records stays off until the record mapping is built from PolicyTek\'s API documentation.';
function assertMapped() {
  if (crmSyncAllowed()) return;
  throw new CrmError(crmMode() === 'connected_unmapped' ? NOT_MAPPED : 'PolicyTek is not connected yet (Integrations › PolicyTek connection).');
}

const id = (prefix) => `${prefix}-${crypto.randomBytes(5).toString('hex')}`;

function upsertClient(c, agentId) {
  const existing = c.crmContactId ? get('SELECT id FROM clients WHERE crm_contact_id = ?', [c.crmContactId]) : null;
  const row = {
    first_name: c.first || '', last_name: c.last || '', dob_enc: encrypt(c.dob), email_enc: encrypt(c.email),
    email_idx: blindIndex('email', c.email), phone_enc: encrypt(c.phone), phone_idx: blindIndex('phone', c.phone),
    state: c.state || null, agent_id: agentId, now: nowIso(),
  };
  if (existing) {
    run(`UPDATE clients SET first_name=@first_name,last_name=@last_name,dob_enc=@dob_enc,email_enc=@email_enc,email_idx=@email_idx,
         phone_enc=@phone_enc,phone_idx=@phone_idx,state=@state,agent_id=@agent_id,updated_at=@now WHERE id=@id`, { ...row, id: existing.id });
    return existing.id;
  }
  const newId = id('CLI');
  run(`INSERT INTO clients(id,crm_contact_id,first_name,last_name,dob_enc,email_enc,email_idx,phone_enc,phone_idx,state,agent_id)
       VALUES(@id,@crm,@first_name,@last_name,@dob_enc,@email_enc,@email_idx,@phone_enc,@phone_idx,@state,@agent_id)`,
  { ...row, id: newId, crm: c.crmContactId });
  return newId;
}

const CRM_COLUMNS = {
  productName: 'product_name', policyNumber: 'policy_number', applicationNumber: 'application_number',
  faceAmount: 'face_amount', annualPremium: 'annual_premium', submittedDate: 'app_submitted_date',
  issueDate: 'issue_date', effectiveDate: 'effective_date',
};

/** Pull CRM records (incremental) into the operational store. */
export async function syncFromCrm({ trigger = 'schedule', full = false } = {}) {
  assertMapped();
  const runId = run('INSERT INTO sync_runs(source,trigger,started_at) VALUES(?,?,?)', ['crm', trigger, nowIso()]).lastInsertRowid;
  const stats = { records: 0, created: 0, updated: 0, unknownAgent: 0, unknownCarrier: 0 };
  try {
    const since = full ? null : getSetting('crm_last_sync_at') || null;
    const startedAt = nowIso();
    const records = await crm().listPolicyRecords({ updatedSince: since });
    for (const r of records) {
      stats.records++;
      tx(() => {
        const agent = r.ownerEmail ? get('SELECT id FROM agents WHERE lower(email) = lower(?)', [r.ownerEmail]) : null;
        if (!agent) stats.unknownAgent++;
        const carrier = get('SELECT id, code FROM carriers WHERE code = ? OR lower(name) = lower(?)', [r.carrierCode, r.carrierName]);
        if (!carrier) { stats.unknownCarrier++; return; }
        const clientId = upsertClient(r.contact, agent?.id || null);
        const crmStd = normalizeCrmStatus(r.stage);
        const snapshot = { stage: r.stage, stdStatus: crmStd, policyNumber: r.policyNumber, issueDate: r.issueDate,
          effectiveDate: r.effectiveDate, applicationNumber: r.applicationNumber, carrierStatus: r.carrierStatus, updatedAt: r.updatedAt };
        const existing = get('SELECT * FROM policies WHERE crm_record_id = ?', [r.crmRecordId]);
        const sources = existing ? JSON.parse(existing.field_sources) : {};
        const asOf = r.updatedAt || nowIso();
        const cols = {};
        for (const [canon, col] of Object.entries(CRM_COLUMNS)) {
          // Carrier-reported values take precedence for display; the CRM fills gaps.
          const cur = sources[col];
          if (cur && cur.source?.startsWith('carrier:') && cur.state === 'reported') continue;
          cols[col] = r[canon] ?? null;
          sources[col] = { source: 'crm', asOf, state: r[canon] == null ? 'empty_in_crm' : 'reported' };
        }
        if (!existing) {
          const pid = id('POL');
          run(`INSERT INTO policies(id,crm_record_id,client_id,agent_id,carrier_id,product_name,policy_number,application_number,face_amount,
                 annual_premium,app_submitted_date,issue_date,effective_date,std_status,std_status_date,status_basis,crm_status_raw,
                 last_crm_update,field_sources,crm_snapshot,needs_review,review_reason)
               VALUES(@id,@crm,@client,@agent,@carrier,@product_name,@policy_number,@application_number,@face_amount,@annual_premium,
                 @app_submitted_date,@issue_date,@effective_date,@std,@std_date,'crm',@raw,@asOf,@sources,@snap,@nr,@rr)`, {
            id: pid, crm: r.crmRecordId, client: clientId, agent: agent?.id || null, carrier: carrier.id, ...cols,
            std: crmStd, std_date: asOf, raw: r.stage, asOf, sources: JSON.stringify(sources), snap: JSON.stringify(snapshot),
            nr: crmStd === STATUS.UNMAPPED || !agent ? 1 : 0,
            rr: crmStd === STATUS.UNMAPPED ? `CRM stage "${r.stage}" has no mapping` : !agent ? `CRM owner ${r.ownerEmail} is not a known agent` : null,
          });
          run('INSERT INTO status_history(policy_id,std_status,raw_status,source,status_date) VALUES(?,?,?,?,?)', [pid, crmStd, r.stage, 'crm', asOf]);
          stats.created++;
        } else {
          const sets = Object.keys(cols).map((c) => `${c}=@${c}`).join(',');
          const params = { ...cols, id: existing.id, raw: r.stage, asOf, sources: JSON.stringify(sources), snap: JSON.stringify(snapshot), agent: agent?.id || existing.agent_id };
          run(`UPDATE policies SET ${sets ? sets + ',' : ''} crm_status_raw=@raw, last_crm_update=@asOf, field_sources=@sources,
               crm_snapshot=@snap, agent_id=@agent, updated_at=datetime('now') WHERE id=@id`, params);
          // Until a carrier has reported, the CRM stage is the best available status.
          if (existing.status_basis === 'crm' && existing.std_status !== crmStd) {
            run('UPDATE policies SET std_status=?, std_status_date=? WHERE id=?', [crmStd, asOf, existing.id]);
            run('INSERT INTO status_history(policy_id,std_status,raw_status,source,status_date) VALUES(?,?,?,?,?)', [existing.id, crmStd, r.stage, 'crm', asOf]);
          }
          reconcilePolicy(existing.id);
          stats.updated++;
        }
      });
    }
    run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['crm_last_sync_at', startedAt]);
    run('UPDATE sync_runs SET finished_at=?, status=?, stats_json=? WHERE id=?', [nowIso(), 'success', JSON.stringify(stats), runId]);
    audit({ actor: 'system:crm-sync', action: 'crm.sync', outcome: 'success', details: { trigger, ...stats } });
    return stats;
  } catch (e) {
    run('UPDATE sync_runs SET finished_at=?, status=?, error=?, stats_json=? WHERE id=?', [nowIso(), 'failure', e.message, JSON.stringify(stats), runId]);
    audit({ actor: 'system:crm-sync', action: 'crm.sync', outcome: 'failure', details: { trigger, error: e.message } });
    throw e;
  }
}

/**
 * Write verified values to the CRM. Old values are always kept in crm_change_log.
 * Success is reported only after a read-back confirms the CRM stored the value.
 * @returns {{ confirmed: boolean, fields: Array<{field, oldValue, newValue, confirmed}>, error?: string }}
 */
export async function updateCrmFields({ policyId, changes, actor = null, reason, source }) {
  const policy = get('SELECT * FROM policies WHERE id = ?', [policyId]);
  if (!policy?.crm_record_id) throw new Error('Policy has no linked CRM record');
  assertMapped();
  const before = await crm().getPolicyRecord(policy.crm_record_id);
  const fields = Object.entries(changes).map(([field, newValue]) => ({ field, oldValue: before[field] ?? null, newValue }));
  const logIds = fields.map((f) => run(`INSERT INTO crm_change_log(policy_id,crm_record_id,field,old_value,new_value,source,actor_user_id,reason,confirmed)
      VALUES(?,?,?,?,?,?,?,?,0)`, [policyId, policy.crm_record_id, f.field, f.oldValue == null ? null : String(f.oldValue),
    f.newValue == null ? null : String(f.newValue), source, actor?.id || null, reason]).lastInsertRowid);
  let error = null;
  try { await crm().updatePolicyRecord(policy.crm_record_id, changes); } catch (e) { error = e.message; }
  let after = null;
  try { after = await crm().getPolicyRecord(policy.crm_record_id); } catch (e) { error = error || `Read-back failed: ${e.message}`; }
  fields.forEach((f, i) => {
    f.confirmed = !!after && String(after[f.field] ?? '') === String(f.newValue ?? '');
    run('UPDATE crm_change_log SET confirmed=?, verify_detail=? WHERE id=?', [f.confirmed ? 1 : 0,
      f.confirmed ? 'Read-back matched' : `Read-back value: ${after ? JSON.stringify(after[f.field]) : 'unavailable'}${error ? ' — ' + error : ''}`, logIds[i]]);
  });
  const confirmed = fields.every((f) => f.confirmed);
  if (after) {
    const snap = JSON.parse(policy.crm_snapshot || '{}');
    Object.assign(snap, { stage: after.stage, stdStatus: normalizeCrmStatus(after.stage), policyNumber: after.policyNumber,
      issueDate: after.issueDate, effectiveDate: after.effectiveDate, carrierStatus: after.carrierStatus, updatedAt: after.updatedAt });
    run('UPDATE policies SET crm_snapshot=?, crm_status_raw=?, last_crm_update=? WHERE id=?', [JSON.stringify(snap), after.stage, after.updatedAt || nowIso(), policyId]);
  }
  audit({ user: actor, actor: actor?.email || 'system:auto-crm-update', action: 'crm.update', resourceType: 'policy', resourceId: policyId,
    outcome: confirmed ? 'success' : 'failure', details: { crmRecordId: policy.crm_record_id, fields, reason, source, error } });
  reconcilePolicy(policyId);
  return { confirmed, fields, error };
}

export const crmRecordUrl = (crmRecordId) => (crmRecordId ? crm().recordUrl(crmRecordId) : null);

export async function describeCrm() {
  assertMapped();
  const meta = await crm().describe();
  return { meta, mapping: crm().mapping };
}

export const crmChangeHistory = (policyId) =>
  all(`SELECT l.*, u.name AS actor_name FROM crm_change_log l LEFT JOIN users u ON u.id = l.actor_user_id
       WHERE l.policy_id = ? ORDER BY l.id DESC`, [policyId]);
