// Policy status normalization engine.
// Maps each carrier's own status vocabulary onto the internal status system,
// keeping the carrier's original wording alongside. Never guesses: an unknown
// status becomes UNMAPPED and is flagged for human review.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATUS, isStatus, REQUIREMENT_CATEGORY_LABEL } from './statuses.js';

const mapDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'carriers', 'status-maps');
const cache = new Map();

export function loadStatusMap(code) {
  if (cache.has(code)) return cache.get(code);
  const file = path.join(mapDir, `${code}.json`);
  const m = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { statuses: {}, requirementCategories: {} };
  for (const [raw, v] of Object.entries(m.statuses || {})) {
    if (!isStatus(v.status)) throw new Error(`Status map ${code}: "${raw}" maps to unknown status ${v.status}`);
  }
  cache.set(code, m);
  return m;
}
export function clearStatusMapCache() { cache.clear(); }

/** Map a CRM stage to the standardized status. */
export function normalizeCrmStatus(raw) {
  const m = loadStatusMap('CRM');
  const hit = m.statuses[raw];
  return hit ? hit.status : STATUS.UNMAPPED;
}
export function crmStageFor(stdStatus) {
  return loadStatusMap('CRM').reverse?.[stdStatus] || null;
}

const KEYWORDS = [
  [/attending physician|\bAPS\b/i, 'aps'],
  [/medical record|records from|hospital/i, 'medical_records'],
  [/para ?med|exam/i, 'exam'],
  [/blood|urine|lab/i, 'labs'],
  [/financ|income|net worth|tax return|business valuation/i, 'financial'],
  [/sign|signature|unsigned|HIPAA authorization|form/i, 'signature'],
  [/premium|payment|CWA|EFT|bank draft|check/i, 'initial_premium'],
  [/amend|delivery receipt|statement of good health/i, 'amendment'],
  [/phone interview|telephone interview|PHI/i, 'phone_interview'],
];

/** Requirement category: carrier's own code mapping first, keyword fallback (marked as auto-classified). */
export function categorizeRequirement(carrierCode, req) {
  if (req.category && REQUIREMENT_CATEGORY_LABEL[req.category]) return { category: req.category, categorySource: 'entered_by_staff' };
  const m = loadStatusMap(carrierCode);
  const fromCode = req.code && m.requirementCategories?.[req.code];
  if (fromCode) return { category: fromCode, categorySource: 'carrier_code' };
  for (const [re, cat] of KEYWORDS) if (re.test(req.description || '')) return { category: cat, categorySource: 'auto_classified' };
  return { category: 'other', categorySource: 'auto_classified' };
}

/**
 * @param {string} carrierCode
 * @param {object} rec canonical carrier record (see carriers/CarrierAdapter.js)
 * @returns {{ status, decisionType, statusNote, needsReview, reviewReason }}
 */
export function normalizeCarrierStatus(carrierCode, rec) {
  const m = loadStatusMap(carrierCode);
  const hit = m.statuses[String(rec.statusRaw ?? '').trim()];
  if (!hit) {
    return {
      status: STATUS.UNMAPPED, decisionType: null, statusNote: null, needsReview: true,
      reviewReason: `Carrier status "${rec.statusRaw}" has no mapping for ${carrierCode}. Add it to status-maps/${carrierCode}.json.`,
    };
  }
  let status = hit.status;
  let statusNote = null;
  const outstanding = (rec.requirements || []).filter((r) => r.status === 'outstanding');

  // Pending underwriting with open requirements = additional requirements needed.
  if (status === STATUS.PENDING_UW && outstanding.length > 0) status = STATUS.REQUIREMENTS_NEEDED;

  // Issued is not paid, and paid is not in force. Only the carrier can say "in force".
  if (status === STATUS.ISSUED) {
    const fp = rec.firstPremium;
    if (fp === undefined) {
      statusNote = 'Carrier does not report first-premium status; payment cannot be confirmed from this source.';
    } else if (fp?.status === 'not_received') {
      status = STATUS.ISSUED_NOT_PAID;
    } else if (fp?.status === 'received') {
      statusNote = 'First premium received per carrier; carrier has not yet reported the policy as in force.';
    } else {
      statusNote = 'Carrier reported no first-premium status for this policy.';
    }
  }
  if (status === STATUS.PAID_IN_FORCE && rec.firstPremium?.status === 'not_received') {
    return {
      status, decisionType: hit.decision || null, statusNote, needsReview: true,
      reviewReason: 'Carrier reports the policy in force but also reports the first premium as not received.',
    };
  }
  return { status, decisionType: hit.decision || null, statusNote, needsReview: false, reviewReason: null };
}

const DEFAULT_DECISION = { DECLINED: 'declined', WITHDRAWN: 'withdrawn', NOT_TAKEN: 'not_taken', CANCELED: 'canceled' };
/**
 * Status recorded by a person from a carrier portal: they choose the standard status and copy the
 * portal's wording verbatim. The same issued/paid and requirements rules apply as for carrier feeds.
 */
export function normalizeManualStatus(rec) {
  let status = rec.stdStatus;
  if (!isStatus(status) || status === STATUS.UNMAPPED) {
    return { status: STATUS.UNMAPPED, decisionType: null, statusNote: null, needsReview: true, reviewReason: `Entered status "${rec.stdStatus}" is not a standard status.` };
  }
  let statusNote = null;
  const outstanding = (rec.requirements || []).filter((r) => r.status === 'outstanding');
  if (status === STATUS.PENDING_UW && outstanding.length > 0) status = STATUS.REQUIREMENTS_NEEDED;
  if (status === STATUS.ISSUED) {
    if (rec.firstPremium?.status === 'not_received') status = STATUS.ISSUED_NOT_PAID;
    else if (rec.firstPremium?.status === 'received') statusNote = 'First premium received per carrier portal; the portal does not yet show the policy as in force.';
    else statusNote = 'First-premium status was not recorded from the portal; payment cannot be confirmed.';
  }
  const decisionType = rec.decisionType || DEFAULT_DECISION[status] || null;
  return { status, decisionType, statusNote, needsReview: false, reviewReason: null };
}
