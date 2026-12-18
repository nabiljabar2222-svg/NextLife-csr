// CRM <-> carrier reconciliation. Compares the last CRM snapshot with the last
// carrier snapshot and opens / updates / closes discrepancies. Never changes
// either side's data: humans (or an explicitly authorized auto-update rule)
// decide what to write.
import { all, get, run } from '../db/index.js';
import { STATUS_RANK, STATUS_LABEL, GROUPS } from '../normalization/statuses.js';

export const RECONCILED_FIELDS = {
  status: 'Policy status',
  policyNumber: 'Policy number',
  issueDate: 'Issue date',
  effectiveDate: 'Effective date',
};

const norm = (v) => (v == null || v === '' ? null : String(v).trim());

function classify(field, crmVal, carrierVal) {
  if (crmVal === null) return 'crm_missing';
  if (field === 'status') {
    const terminal = (s) => GROUPS.closed_unsuccessful.includes(s);
    // CRM at an earlier (or less specific, same-rank) pipeline step than the carrier, not contradicting it.
    if (!terminal(crmVal) && STATUS_RANK[crmVal] <= STATUS_RANK[carrierVal]) return 'crm_behind';
  }
  return 'conflict';
}

/** @returns {Array} discrepancies newly opened by this call */
export function reconcilePolicy(policyId) {
  const p = get('SELECT id, crm_snapshot, carrier_snapshot FROM policies WHERE id = ?', [policyId]);
  if (!p) return [];
  const crm = JSON.parse(p.crm_snapshot || '{}');
  const car = JSON.parse(p.carrier_snapshot || '{}');
  if (!car.retrievedAt) return []; // nothing from the carrier yet
  const opened = [];
  const pairs = {
    status: [norm(crm.stdStatus), norm(car.stdStatus)],
    policyNumber: [norm(crm.policyNumber), norm(car.policyNumber)],
    issueDate: [norm(crm.issueDate), norm(car.issueDate)],
    effectiveDate: [norm(crm.effectiveDate), norm(car.effectiveDate)],
  };
  for (const [field, [crmVal, carVal]] of Object.entries(pairs)) {
    // Only compare fields the carrier actually reported a value for, and skip unmapped statuses.
    const carrierProvided = car.provided?.includes(field === 'status' ? 'statusRaw' : field);
    const open = get(`SELECT * FROM discrepancies WHERE policy_id = ? AND field = ? AND status = 'open'`, [policyId, field]);
    const differs = carrierProvided && carVal !== null && carVal !== 'UNMAPPED' && crmVal !== 'UNMAPPED' && crmVal !== carVal;
    if (!differs) {
      if (open) run(`UPDATE discrepancies SET status='resolved_consistent', resolved_at=datetime('now'), resolution_note='CRM and carrier now agree' WHERE id=?`, [open.id]);
      continue;
    }
    const kind = classify(field, crmVal, carVal);
    if (open) {
      if (open.crm_value !== crmVal || open.carrier_value !== carVal || open.kind !== kind) {
        run('UPDATE discrepancies SET crm_value=?, carrier_value=?, kind=?, carrier_source=?, detected_at=datetime(\'now\') WHERE id=?',
          [crmVal, carVal, kind, car.source, open.id]);
      }
      continue;
    }
    const id = run(`INSERT INTO discrepancies(policy_id,field,kind,crm_value,carrier_value,carrier_source) VALUES(?,?,?,?,?,?)`,
      [policyId, field, kind, crmVal, carVal, car.source]).lastInsertRowid;
    opened.push({ id, policyId, field, kind, crmVal, carVal });
  }
  return opened;
}

export function describeDiscrepancyValue(field, v) {
  if (v == null) return '— (empty)';
  return field === 'status' ? STATUS_LABEL[v] || v : v;
}

export const openDiscrepanciesFor = (policyId) =>
  all(`SELECT * FROM discrepancies WHERE policy_id = ? AND status = 'open' ORDER BY detected_at DESC`, [policyId]);
