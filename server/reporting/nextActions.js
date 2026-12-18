// Deterministic "suggested next step" rules and plain-English interpretations.
// Output is always labelled as a suggestion / interpretation — never as a carrier statement.
import { STATUS } from '../normalization/statuses.js';
import { getSettingInt } from '../db/index.js';

export const daysSince = (iso) => (iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000) : null);

export function outstandingIssue(p, reqs, openDisc = 0) {
  const out = reqs.filter((r) => r.status === 'outstanding');
  if (p.std_status === STATUS.UNMAPPED || p.needs_review) return p.review_reason || 'Needs human review';
  if (out.length) return out.length === 1 ? out[0].description : `${out[0].description} (+${out.length - 1} more)`;
  if ([STATUS.DECLINED, STATUS.CANCELED, STATUS.WITHDRAWN, STATUS.NOT_TAKEN].includes(p.std_status)) {
    return p.decision_reason || p.cancellation_reason || p.withdrawal_reason || 'Carrier reason not provided by this source';
  }
  if (p.std_status === STATUS.ISSUED_NOT_PAID) return 'First premium not received';
  if (p.std_status === STATUS.PAID_IN_FORCE && p.premium_status === 'past_due') return `Premium past due${p.paid_to_date ? ` (paid to ${String(p.paid_to_date).slice(0, 10)})` : ''}`;
  if (p.std_status === STATUS.PAID_IN_FORCE && p.premium_status === 'grace_period') return `Premium in grace period${p.paid_to_date ? ` (paid to ${String(p.paid_to_date).slice(0, 10)})` : ''}`;
  if (p.std_status === STATUS.ISSUED && !p.first_premium_status) return 'Payment status not reported by carrier';
  if (p.action_required) return p.action_required;
  if (openDisc) return 'CRM and carrier records disagree';
  return null;
}

export function suggestedNextActions(p, reqs, { openDiscrepancies = 0 } = {}) {
  const a = [];
  const out = reqs.filter((r) => r.status === 'outstanding');
  const pendingDays = daysSince(p.app_submitted_date);
  const statusDays = daysSince(p.std_status_date);
  for (const r of out) {
    const age = daysSince(r.ordered_date);
    const ageTxt = age != null ? ` (outstanding ${age} days)` : '';
    switch (r.category) {
      case 'aps': a.push(`Follow up with the physician's office on the APS${ageTxt}; confirm the carrier's vendor has the HIPAA authorization.`); break;
      case 'medical_records': a.push(`Confirm the medical records request was received by the provider${ageTxt}.`); break;
      case 'signature': a.push(`Get the client's signature on: ${r.description}${ageTxt}.`); break;
      case 'initial_premium': a.push(`Collect the initial premium / confirm bank-draft authorization${ageTxt}.`); break;
      case 'financial': a.push(`Request the financial documentation from the client${ageTxt}.`); break;
      case 'exam': case 'labs': a.push(`Confirm the exam/lab appointment is scheduled with the client${ageTxt}.`); break;
      case 'phone_interview': a.push(`Ask the client to complete the carrier phone interview${ageTxt}.`); break;
      default: a.push(`Resolve requirement: ${r.description}${ageTxt}.`);
    }
  }
  switch (p.std_status) {
    case STATUS.APP_SUBMITTED:
    case STATUS.PENDING_UW:
      if (pendingDays != null && pendingDays > getSettingInt('pending_alert_days')) a.push(`Pending ${pendingDays} days — request an underwriting status update from the carrier.`);
      break;
    case STATUS.APPROVED:
      a.push(p.decision_type === 'rated'
        ? 'Review the rated offer (class/premium) with the client before delivery.'
        : 'Confirm delivery requirements and initial premium so the carrier can issue.');
      break;
    case STATUS.PAID_IN_FORCE:
      if (['past_due', 'grace_period'].includes(p.premium_status)) a.push('Get the premium current (check the bank draft) before it lapses — chargeback risk.');
      break;
    case STATUS.ISSUED_NOT_PAID:
      a.push(`Collect the first premium and complete delivery${statusDays != null ? ` (issued ${statusDays} days ago)` : ''}.`);
      break;
    case STATUS.ISSUED:
      if (!p.first_premium_status) a.push('Confirm with the carrier whether the first premium has posted (this carrier does not report it).');
      else if (p.first_premium_status === 'received') a.push('Premium received — confirm delivery receipt so the carrier places the policy in force.');
      break;
    case STATUS.DECLINED:
      a.push(p.decision_type === 'postponed'
        ? 'Inform the client of the postponement and calendar the reapply date the carrier gave.'
        : 'Inform the client. Any alternative-carrier recommendation is the licensed agent\'s decision.');
      if (!p.decision_reason) a.push('Carrier reason not available from this source — request the decision letter / check correspondence.');
      break;
    case STATUS.WITHDRAWN:
      a.push(p.decision_type === 'closed_incomplete' ? 'Contact the client about reopening or a new application.' : 'Confirm withdrawal reason is recorded in the CRM.');
      break;
    case STATUS.CANCELED:
      a.push('Contact the client about reinstatement options if still within the carrier\'s reinstatement period.');
      break;
    case STATUS.NOT_TAKEN:
      a.push('Record the not-taken reason with the agent; check for chargeback exposure.');
      break;
    case STATUS.UNMAPPED:
      a.push('Admin: map this carrier status in the status map, then re-sync.');
      break;
    default: break;
  }
  if (openDiscrepancies) a.push('Review the CRM vs carrier mismatch in the review queue.');
  const stale = getSettingInt('stale_record_days');
  const lastAny = [p.last_carrier_update, p.last_crm_update].filter(Boolean).sort().pop();
  if (!['PAID_IN_FORCE', 'DECLINED', 'CANCELED', 'WITHDRAWN', 'NOT_TAKEN'].includes(p.std_status) && daysSince(lastAny) > stale) {
    a.push(`No update in ${daysSince(lastAny)} days — refresh from the carrier.`);
  }
  return [...new Set(a)];
}

const CLASS_NOTES = [
  [/table\s*(\d+)/i, (m) => `"Table ${m[1]}" is a substandard rating: the premium is typically about ${Number(m[1]) * 25}% above standard. Confirm the exact premium on the carrier's offer.`],
  [/flat extra/i, () => 'A flat extra adds a fixed charge per $1,000 of coverage on top of the base premium, usually for a set number of years.'],
  [/preferred plus|super preferred/i, () => 'Best available underwriting class for this carrier.'],
  [/standard plus/i, () => 'Between preferred and standard pricing.'],
];
const CATEGORY_NOTES = {
  aps: 'An Attending Physician Statement is a copy of the client\'s records from their doctor. Turnaround is often several weeks and depends on the physician\'s office.',
  medical_records: 'The carrier needs records beyond what was submitted; usually requested from a hospital or specialist.',
  signature: 'Usually a form the client must sign (amendment, HIPAA authorization, illustration). Underwriting or issue cannot finish without it.',
  initial_premium: 'Many carriers will not issue, or will not place in force, until the first premium is received.',
  financial: 'Typically required for large face amounts: income, net worth or business financials justifying the coverage.',
};

/** Plain-English interpretation. Callers must label it "AI-generated interpretation". */
export function interpretation(p, reqs) {
  const notes = [];
  // A rating only matters while the offer is live (approved / issued / still pending), not after a lapse or decline.
  const ratingRelevant = ['PENDING_UW', 'REQUIREMENTS_NEEDED', 'APPROVED', 'ISSUED', 'ISSUED_NOT_PAID'].includes(p.std_status) || p.decision_type === 'rated';
  if (ratingRelevant) for (const [re, fn] of CLASS_NOTES) { const m = (p.underwriting_class || '').match(re); if (m) { notes.push(fn(m)); break; } }
  const cats = new Set(reqs.filter((r) => r.status === 'outstanding').map((r) => r.category));
  for (const c of cats) if (CATEGORY_NOTES[c]) notes.push(CATEGORY_NOTES[c]);
  if (p.std_status === STATUS.ISSUED_NOT_PAID) notes.push('Issued means the carrier created the contract; coverage generally is not in force until the first premium is paid and delivery requirements are met.');
  if (p.decision_type === 'postponed') notes.push('A postponement is not a permanent decline: the carrier will reconsider after the period it states.');
  return notes;
}

const PREMIUM_LABEL = { current: 'Current', grace_period: 'In grace period', past_due: 'Past due', lapsed: 'Lapsed' };
/** One plain payment status for a policy, from what the carrier (or a portal check-in) reported. Never assumed. */
export function paymentStatus(p) {
  const pt = p.paid_to_date ? ` · paid to ${String(p.paid_to_date).slice(0, 10)}` : '';
  if (p.premium_status && PREMIUM_LABEL[p.premium_status]) return { key: p.premium_status, label: PREMIUM_LABEL[p.premium_status] + pt };
  if (p.first_premium_status === 'not_received') return { key: 'first_not_received', label: 'First premium not received' };
  if (p.first_premium_status === 'received') return { key: 'first_received', label: 'First premium received' + pt };
  if (['LEAD', 'APP_STARTED', 'APP_SUBMITTED', 'PENDING_UW', 'REQUIREMENTS_NEEDED', 'APPROVED', 'DECLINED', 'WITHDRAWN'].includes(p.std_status)) return { key: 'not_applicable', label: 'Not issued' };
  return { key: 'unknown', label: 'Not reported' };
}
