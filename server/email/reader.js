// Reads a carrier status email: which carrier sent it, which policy it is about, and what
// it says happened. Every finding keeps the carrier's own sentence as evidence. Nothing
// here decides anything: the intake applies an update only when all three are certain.
import { all, get } from '../db/index.js';
import { STATUS, STATUS_RANK } from '../normalization/statuses.js';

// Sender domains per carrier code. Best known defaults; editable per carrier in Integrations.
export const DEFAULT_EMAIL_DOMAINS = {
  AET: ['aetna.com', 'aetnaseniorproducts.com', 'cvshealth.com'],
  AMR: ['americo.com'],
  FID: ['fidelitylife.com', 'instabrain.io'],
  CBG: ['corebridgefinancial.com', 'aig.com'],
  ETH: ['ethos.com', 'ethoslife.com'],
  TRA: ['transamerica.com'],
  MOO: ['mutualofomaha.com'],
  AFL: ['aflac.com'],
};
const NAME_HINTS = {
  AET: [/\baetna\b/i], AMR: [/\bamerico\b/i], FID: [/\bfidelity life\b/i, /\binstabrain\b/i], CBG: [/\bcorebridge\b/i],
  ETH: [/\bethos\b/i], TRA: [/\btransamerica\b/i], MOO: [/\bmutual of omaha\b/i], AFL: [/\baflac\b/i],
};

// Status phrases. `adverse` outcomes are never recorded without a person confirming.
const RULES = [
  { key: 'not_taken', status: STATUS.NOT_TAKEN, adverse: true, re: [/\bnot taken\b/i, /\bfree[- ]look (cancel+ation|refund|return)/i, /\breturned (the policy )?(during|within) the free[- ]look/i] },
  { key: 'canceled', status: STATUS.CANCELED, adverse: true, re: [/\b(policy|coverage) (has been |was |is )?(cancel+ed|terminated)\b/i, /\bcancel+ation (notice|confirmation)\b/i] },
  { key: 'withdrawn', status: STATUS.WITHDRAWN, adverse: true, re: [/\b(application|case|app) (has been |was )?withdrawn\b/i, /\bclosed (as |due to being )?incomplete\b/i, /\bwe (have )?closed (the|this|your) (application|case|file)\b/i] },
  { key: 'declined', status: STATUS.DECLINED, adverse: true, re: [/\b(application|coverage|case|applicant) (has been |was )?declined\b/i, /\bunable to (offer|approve|issue|provide) (coverage|this policy|a policy)/i, /\badverse (underwriting )?decision\b/i, /\bnot able to offer (coverage|a policy)/i] },
  { key: 'in_force', status: STATUS.PAID_IN_FORCE, re: [/\b(now |has been |been )?placed in force\b/i, /\bpolicy is (now )?in force\b/i, /\b(initial|first) premium (has been |was )?(received|collected|drafted)\b/i] },
  { key: 'issued', status: STATUS.ISSUED, re: [/\bpolicy (has been |was )?issued\b/i, /\b(has been|was|been) issued\b/i, /\bissued and (mailed|sent|delivered)\b/i] },
  { key: 'approved', status: STATUS.APPROVED, re: [/\b(application|case|applicant|policy) (has been |was )?approved\b/i, /\bapproved (as applied|for coverage|at)\b/i, /\bunderwriting approval\b/i] },
  { key: 'requirements', status: STATUS.REQUIREMENTS_NEEDED, re: [/\b(outstanding|additional|open|pending) requirements?\b/i, /\brequirements? (is |are )?(needed|outstanding|required)\b/i,
    /\b(need|needs|needed|require|requires|required|missing)\b.{0,50}\b(signature|signed|form|aps|attending physician|medical records|amendment|phone interview|tele-?interview|voided check|bank (info|information)|hipaa)/i] },
  { key: 'underwriting', status: STATUS.PENDING_UW, re: [/\b(is|are|remains?) (currently )?(in|under) (underwriting|review)\b/i, /\bsent to underwriting\b/i, /\bunderwriting (is )?(reviewing|review)\b/i] },
  { key: 'submitted', status: STATUS.APP_SUBMITTED, re: [/\b(application|app) (has been |was )?(received|submitted)\b/i, /\bwe (have )?received (your|the) (application|app)\b/i] },
];
const PAYMENT_RULES = [
  { key: 'lapsed', premiumStatus: 'lapsed', adverse: true, re: [/\b(has |have |policy )lapsed\b/i, /\blapse (notice|letter|pending)\b/i] },
  { key: 'past_due', premiumStatus: 'past_due', re: [/\bpast[- ]due\b/i, /\b(payment|draft|premium) (was |has been )?returned\b/i, /\bnon[- ]?sufficient funds\b|\binsufficient funds\b|\bNSF\b/i, /\b(missed|unable to (draft|collect)) (the )?(payment|premium|draft)\b/i] },
  { key: 'grace', premiumStatus: 'grace_period', re: [/\bgrace period\b/i] },
];
const NEGATION = /\b(not|no longer|never|isn't|wasn't|hasn't|has not|have not|was not|is not|cannot|unable to be)\s+(yet\s+)?(been\s+)?$/i;

function sentences(text) {
  return text.replace(/\r/g, '').split(/(?<=[.!?])\s+|\n{1,}/).map((s) => s.replace(/^[>\s]+/, '').replace(/\s+/g, ' ').trim()).filter((s) => s.length > 3);
}
function findIn(rule, list) {
  for (const s of list) {
    for (const re of rule.re) {
      const m = re.exec(s);
      if (m && !NEGATION.test(s.slice(Math.max(0, m.index - 30), m.index))) return s.slice(0, 300);
    }
  }
  return null;
}

/** Senders: the header From, plus any "From:" lines of a forwarded message. */
export function senderDomains(fromHeader, text) {
  const out = new Set();
  const grab = (s) => { for (const m of String(s || '').matchAll(/[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})/gi)) out.add(m[1].toLowerCase()); };
  grab(fromHeader);
  for (const m of String(text || '').matchAll(/^\s*>?\s*From:\s*(.+)$/gim)) grab(m[1]);
  return [...out];
}

export function carrierDomains(carrier) {
  const s = JSON.parse(carrier.settings_json || '{}');
  return (Array.isArray(s.emailDomains) && s.emailDomains.length ? s.emailDomains : DEFAULT_EMAIL_DOMAINS[carrier.code] || []).map((d) => d.toLowerCase());
}

function detectCarrier(domains, subject, text) {
  const carriers = all('SELECT * FROM carriers');
  const byDomain = carriers.filter((c) => carrierDomains(c).some((d) => domains.some((x) => x === d || x.endsWith(`.${d}`))));
  if (byDomain.length === 1) return { carrier: byDomain[0], how: 'sender' };
  const hay = `${subject}\n${text.slice(0, 4000)}`;
  const byName = carriers.filter((c) => (NAME_HINTS[c.code] || [new RegExp(`\\b${c.name.replace(/[^\w ]/g, '')}\\b`, 'i')]).some((re) => re.test(hay)));
  if (byName.length === 1) return { carrier: byName[0], how: 'name' };
  return { carrier: null, how: byDomain.length + byName.length > 1 ? 'several' : 'none' };
}

/** Policy or application numbers that exist in the system. */
function detectPolicies(subject, text, carrierId) {
  const tokens = new Set();
  for (const m of `${subject}\n${text}`.matchAll(/\b([A-Z]{0,4}[- ]?\d[\dA-Z-]{4,17})\b/gi)) {
    const t = m[1].replace(/[\s]/g, '').toUpperCase();
    if (/\d{5,}/.test(t.replace(/-/g, '')) && t.length <= 20) { tokens.add(t); tokens.add(t.replace(/-/g, '')); }
  }
  const refs = [...tokens].slice(0, 60);
  if (!refs.length) return [];
  const qs = refs.map(() => '?').join(',');
  return all(`SELECT id, carrier_id, std_status, policy_number, application_number, premium_status FROM policies
    WHERE (upper(policy_number) IN (${qs}) OR upper(application_number) IN (${qs}))${carrierId ? ' AND carrier_id = ?' : ''}`,
  [...refs, ...refs, ...(carrierId ? [carrierId] : [])]);
}

/** Insured names mentioned in the email: suggestions for a reviewer only, never applied by name alone. */
function nameSuggestions(text, carrierId) {
  const hay = text.slice(0, 6000).toLowerCase();
  const rows = all(`SELECT p.id, p.carrier_id, c.first_name, c.last_name FROM policies p JOIN clients c ON c.id = p.client_id
    WHERE p.carrier_id = COALESCE(?, p.carrier_id)`, [carrierId]);
  return rows.filter((r) => r.last_name && r.first_name && r.last_name.length > 2 && hay.includes(`${r.first_name} ${r.last_name}`.toLowerCase()))
    .slice(0, 5).map((r) => r.id);
}

/**
 * @returns {{carrierId, carrierHow, policyId, policyCandidates, nameCandidates, findings, status, premiumStatus,
 *            actionRequired, evidence, adverse}}
 */
export function readEmail({ from, subject = '', text = '' }) {
  const domains = senderDomains(from, text);
  const c = detectCarrier(domains, subject, text);
  const policies = detectPolicies(subject, text, c.carrier?.id);
  const carrierId = c.carrier?.id || (policies.length === 1 ? policies[0].carrier_id : null);
  // The body's own sentences first; the subject line only if the body says nothing.
  const list = [...sentences(text.slice(0, 20000)), ...sentences(subject)];
  const findings = [];
  for (const r of RULES) { const ev = findIn(r, list); if (ev) findings.push({ key: r.key, status: r.status, adverse: !!r.adverse, evidence: ev }); }
  const payments = [];
  for (const r of PAYMENT_RULES) { const ev = findIn(r, list); if (ev) payments.push({ key: r.key, premiumStatus: r.premiumStatus, adverse: !!r.adverse, evidence: ev }); }
  return {
    senderDomains: domains, carrierId, carrierHow: c.carrier ? c.how : policies.length === 1 ? 'policy_number' : c.how,
    policyCandidates: policies.map((p) => p.id), nameCandidates: policies.length ? [] : nameSuggestions(text, carrierId),
    findings, payments,
  };
}

/** Pick one outcome from the findings. Several different statuses = unclear. */
export function decide(found, policy) {
  const fs = found.findings;
  const statuses = [...new Set(fs.map((f) => f.status))];
  // Requirements mentioned alongside "in underwriting" is still one picture: requirements needed.
  let core = statuses.filter((s) => !(s === STATUS.PENDING_UW && statuses.includes(STATUS.REQUIREMENTS_NEEDED)))
    .filter((s) => !(s === STATUS.APP_SUBMITTED && statuses.length > 1));
  const pay = found.payments[0] || null;
  const adverseOnes = fs.filter((x) => x.adverse && core.includes(x.status));
  // Several forward steps in one email ("approved and issued") describe the latest one.
  if (core.length > 1 && !adverseOnes.length) core = [core.reduce((a, b) => (STATUS_RANK[b] > STATUS_RANK[a] ? b : a))];
  if (core.length > 1) return { review: `The email mentions more than one outcome (${fs.map((f) => f.key).join(', ')}).`, evidence: fs.map((x) => x.evidence) };
  const f = core.length ? fs.find((x) => x.status === core[0]) : null;
  const reqNote = fs.find((x) => x.status === STATUS.REQUIREMENTS_NEEDED);
  if (!f && !pay) return { none: true };
  const out = {
    stdStatus: f ? f.status : policy?.std_status, statusRaw: (f || pay).evidence.slice(0, 200), evidence: [f?.evidence, pay?.evidence].filter(Boolean),
    premiumStatus: pay ? pay.premiumStatus : undefined,
    actionRequired: reqNote ? reqNote.evidence : undefined,
    adverse: !!(f?.adverse || pay?.adverse),
  };
  if (!policy) return { ...out, review: 'No policy in the system matches a policy or application number in this email.' };
  if (out.adverse) return { ...out, review: 'Adverse outcome: a person confirms it before it is recorded.' };
  if (pay && !f && !['PAID_IN_FORCE', 'ISSUED', 'ISSUED_NOT_PAID'].includes(policy.std_status)) return { ...out, review: 'A premium notice for a policy that is not shown as issued or in force.' };
  if (f && STATUS_RANK[f.status] < STATUS_RANK[policy.std_status] && STATUS_RANK[policy.std_status] < 9) {
    return { ...out, review: 'This would move the policy back to an earlier stage (the email may be older than the last update).' };
  }
  if (STATUS_RANK[policy.std_status] === 9 && f) return { ...out, review: 'The policy is already closed; an email reopening it needs a person to confirm.' };
  if (f && f.status === policy.std_status && !pay && f.status !== STATUS.REQUIREMENTS_NEEDED) return { ...out, same: true };
  if (pay && !f && pay.premiumStatus === policy.premium_status) return { ...out, same: true };
  return out;
}

export const policyById = (id) => (id ? get('SELECT * FROM policies WHERE id = ?', [id]) : null);
