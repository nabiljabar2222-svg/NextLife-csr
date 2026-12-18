// Sandbox data generator: fictional clients and agents, a stand-in for the agency's
// PolicyTek CRM, and sample CSR portal check-ins for the agency's real carriers.
// No real client data. Deterministic (seeded).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from '../config.js';

export const SANDBOX_DIR = path.join(DATA_DIR, 'sandbox');

function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

export const AGENTS = [
  { id: 'AGT-001', name: 'Michael Torres', npn: '17845521', email: 'mike@demo-agency.test', manager: 'USR-MGR' },
  { id: 'AGT-002', name: 'Sarah Chen', npn: '18822013', email: 'sarah@demo-agency.test', manager: 'USR-MGR' },
  { id: 'AGT-003', name: 'David Okafor', npn: '19034478', email: 'david@demo-agency.test', manager: 'USR-MGR' },
  { id: 'AGT-004', name: 'Jessica Ramirez', npn: '16677340', email: 'jessica@demo-agency.test', manager: null },
  { id: 'AGT-005', name: 'Robert Kim', npn: '20011987', email: 'robert@demo-agency.test', manager: null },
  { id: 'AGT-006', name: 'Emily Watson', npn: '17459902', email: 'emily@demo-agency.test', manager: null },
];

// The agency's contracted carriers (all through its IMO, Family First Life). None has an API connected:
// CSRs check each carrier's agent portal and record what it shows (see routes: carrier-entry).
// Product names are generic placeholders until the agency confirms its actual product list.
export const CARRIERS = [
  { id: 'CAR-AET', code: 'AET', name: 'Aetna', type: 'manual_entry', adapter: 'manual_portal', access: 'approved', poll: 0, webhooks: 0, cred: null,
    notes: 'Contracted through Family First Life (IMO). No API or data feed connected: a CSR checks the Aetna agent portal and records the status here.', products: ['Final Expense Whole Life'], weight: 14 },
  { id: 'CAR-AMR', code: 'AMR', name: 'Americo', type: 'manual_entry', adapter: 'manual_portal', access: 'approved', poll: 0, webhooks: 0, cred: null,
    notes: 'Contracted through Family First Life (IMO). No API or data feed connected: a CSR checks the Americo agent portal and records the status here.', products: ['Final Expense Whole Life', 'Final Expense Whole Life', 'Indexed Universal Life'], weight: 16 },
  { id: 'CAR-FID', code: 'FID', name: 'Fidelity Life (InstaBrain)', type: 'manual_entry', adapter: 'manual_portal', access: 'approved', poll: 0, webhooks: 0, cred: null,
    notes: 'Contracted through Family First Life (IMO). No API or data feed connected: a CSR checks the Fidelity Life agent portal and records the status here.', products: ['Final Expense Whole Life'], weight: 8 },
  { id: 'CAR-CBG', code: 'CBG', name: 'Corebridge', type: 'manual_entry', adapter: 'manual_portal', access: 'approved', poll: 0, webhooks: 0, cred: null,
    notes: 'Contracted through Family First Life (IMO). No API or data feed connected: a CSR checks the Corebridge agent portal and records the status here.', products: ['Final Expense Whole Life', 'Indexed Universal Life'], weight: 14 },
  { id: 'CAR-ETH', code: 'ETH', name: 'Ethos', type: 'manual_entry', adapter: 'manual_portal', access: 'approved', poll: 0, webhooks: 0, cred: null,
    notes: 'Contracted through Family First Life (IMO). No API or data feed connected: a CSR checks the Ethos agent portal and records the status here.', products: ['Final Expense Whole Life'], weight: 10 },
  { id: 'CAR-TRA', code: 'TRA', name: 'Transamerica', type: 'manual_entry', adapter: 'manual_portal', access: 'approved', poll: 0, webhooks: 0, cred: null,
    notes: 'Contracted through Family First Life (IMO). No API or data feed connected: a CSR checks the Transamerica agent portal and records the status here.', products: ['Final Expense Whole Life', 'Indexed Universal Life'], weight: 14 },
  { id: 'CAR-MOO', code: 'MOO', name: 'Mutual of Omaha', type: 'manual_entry', adapter: 'manual_portal', access: 'approved', poll: 0, webhooks: 0, cred: null,
    notes: 'Contracted through Family First Life (IMO). No API or data feed connected: a CSR checks the Mutual of Omaha agent portal and records the status here.', products: ['Final Expense Whole Life', 'Final Expense Whole Life', 'Indexed Universal Life'], weight: 16 },
  { id: 'CAR-AFL', code: 'AFL', name: 'Aflac', type: 'manual_entry', adapter: 'manual_portal', access: 'approved', poll: 0, webhooks: 0, cred: null,
    notes: 'Contracted through Family First Life (IMO). No API or data feed connected: a CSR checks the Aflac agent portal and records the status here.', products: ['Final Expense Whole Life'], weight: 8 },
];

const FIRST = ['John', 'Maria', 'James', 'Patricia', 'Robert', 'Linda', 'William', 'Elizabeth', 'Thomas', 'Susan', 'Charles', 'Jessica', 'Daniel', 'Karen', 'Matthew', 'Nancy',
  'Anthony', 'Lisa', 'Mark', 'Betty', 'Steven', 'Sandra', 'Paul', 'Ashley', 'Andrew', 'Kimberly', 'Joshua', 'Donna', 'Kevin', 'Carol', 'Brian', 'Michelle', 'George', 'Amanda',
  'Edward', 'Melissa', 'Ronald', 'Deborah', 'Timothy', 'Stephanie', 'Jason', 'Rebecca', 'Jeffrey', 'Laura', 'Ryan', 'Helen', 'Gary', 'Sharon', 'Nicholas', 'Cynthia', 'Eric', 'Angela'];
const LAST = ['Patterson', 'Rivera', 'Nguyen', 'Brooks', 'Hughes', 'Foster', 'Bryant', 'Russell', 'Griffin', 'Hayes', 'Myers', 'Ford', 'Hamilton', 'Graham', 'Sullivan', 'Wallace',
  'Woods', 'Cole', 'West', 'Jordan', 'Owens', 'Reynolds', 'Fisher', 'Ellis', 'Harrison', 'Gibson', 'McDonald', 'Cruz', 'Marshall', 'Ortiz', 'Gomez', 'Murray', 'Freeman', 'Wells',
  'Webb', 'Simpson', 'Stevens', 'Tucker', 'Porter', 'Hunter', 'Hicks', 'Crawford', 'Henry', 'Boyd', 'Mason', 'Morales', 'Kennedy', 'Warren', 'Dixon', 'Ramos', 'Reyes', 'Burns'];
const STATES = ['TX', 'FL', 'GA', 'NC', 'OH', 'AZ', 'TN', 'PA', 'IL', 'VA'];

const REQS = [
  { cat: 'aps', sml: 'APS', hla: '11', pcl: 'APS', text: (r) => `Attending Physician Statement — Dr. ${pick(r, LAST)} (${pick(r, ['primary care', 'cardiology', 'endocrinology', 'orthopedics'])})`, resp: 'physician' },
  { cat: 'medical_records', sml: 'MEDREC', hla: '12', pcl: 'MR', text: (r) => `Hospital records — ${pick(r, ['St. Mary Regional', 'Lakeside Medical Center', 'Mercy General'])} admission`, resp: 'physician' },
  { cat: 'exam', sml: 'PARAMED', hla: '13', pcl: 'EX', text: () => 'Paramedical exam not completed', resp: 'client' },
  { cat: 'labs', sml: 'BLOOD', hla: '14', pcl: 'LAB', text: () => 'Blood and urine specimen — resubmission required (sample hemolyzed)', resp: 'client' },
  { cat: 'financial', sml: 'FINQ', hla: '15', pcl: 'FIN', text: () => 'Financial questionnaire and most recent tax return to support face amount', resp: 'client' },
  { cat: 'signature', sml: 'SIG', hla: '16', pcl: 'SIG', text: () => pick(rngShared, ['Signed HIPAA authorization missing', 'Owner signature missing on Part 2 of application', 'Signed illustration required', 'Amendment to application — client signature required']), resp: 'client' },
  { cat: 'initial_premium', sml: 'CWA', hla: '18', pcl: 'PREM', text: () => 'Initial premium / bank draft authorization not received', resp: 'agent' },
  { cat: 'phone_interview', sml: 'PHI', hla: '19', pcl: 'TEL', text: () => 'Personal history telephone interview not completed', resp: 'client' },
];
let rngShared = Math.random;
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];

const DECLINE = [
  'Declined: medical history disclosed in the attending physician statement (uncontrolled type 2 diabetes, A1C 9.8) is outside our underwriting guidelines.',
  'Declined: prescription history indicates treatment for conditions not disclosed on the application.',
  'Declined: build (height/weight) exceeds the maximum in our published build chart for this product.',
  'Declined: motor vehicle report shows two DUI convictions within the past five years.',
  'Declined: abnormal liver function results on the lab profile; reconsideration requires a specialist evaluation.',
];
const POSTPONE = ['Postponed: applicant is within 6 months of cardiac stent placement. We will reconsider 6 months after the procedure with updated cardiology records.',
  'Postponed: pending biopsy results. Reapply once results and treatment plan are available.'];
const WITHDRAW = ['Withdrawn at the request of the writing agent.', 'Closed as incomplete — outstanding requirements were not received within 60 days.'];
const CANCEL = ['Lapsed for non-payment of premium after the 31-day grace period.', 'Cancelled during the free-look period at the owner\'s request.', 'Surrendered by the owner.'];
const NOT_TAKEN = ['Not taken — owner declined the policy at delivery.', 'Not taken — delivery requirements were not completed within 60 days of issue.'];

const OUTCOMES = [
  ['APP_SUBMITTED', 5], ['PENDING_UW', 12], ['REQUIREMENTS_NEEDED', 17], ['APPROVED', 6], ['ISSUED_NOT_PAID', 8], ['ISSUED_PAID_NOT_INFORCE', 3],
  ['PAID_IN_FORCE', 22], ['DECLINED', 7], ['POSTPONED', 2], ['WITHDRAWN', 4], ['NOT_TAKEN', 3], ['CANCELED', 5], ['LEAD', 2], ['APP_STARTED', 3],
];
function weighted(r, list) { const total = list.reduce((s, [, w]) => s + w, 0); let x = r() * total; for (const [v, w] of list) { if ((x -= w) < 0) return v; } return list[0][0]; }

const iso = (d) => d.toISOString().slice(0, 10);
const daysAgo = (n, base = new Date()) => { const d = new Date(base); d.setDate(d.getDate() - n); return d; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const min = (a, b) => (a < b ? a : b);

export function generate({ seed = 20261218, count = 170 } = {}) {
  const r = rng(seed);
  rngShared = r;
  const today = new Date();
  const writing = {}; // carrier -> agentId -> number
  for (const c of CARRIERS) { writing[c.code] = {}; AGENTS.forEach((a, i) => { writing[c.code][a.id] = `${c.code}${String(4100 + i * 37 + c.code.charCodeAt(0)).padStart(5, '0')}`; }); }
  const policies = [];
  const usedNames = new Set();
  const forced = [ // a few fixed cases that make the demo questions interesting
    { first: 'John', last: 'Patterson', carrier: 'MOO', agent: 'AGT-001', outcome: 'DECLINED', sub: 41, reason: 'Declined: abnormal liver function results on the lab profile; reconsideration requires a specialist evaluation.', product: 'Indexed Universal Life' },
    { first: 'John', last: 'Rivera', carrier: 'TRA', agent: 'AGT-002', outcome: 'REQUIREMENTS_NEEDED', sub: 23, product: 'Indexed Universal Life' },
    { first: 'Maria', last: 'Gomez', carrier: 'AMR', agent: 'AGT-001', outcome: 'POSTPONED', sub: 37, product: 'Indexed Universal Life' },
    { first: 'Linda', last: 'Hayes', carrier: 'AET', agent: 'AGT-001', outcome: 'CANCELED', sub: 110, product: 'Final Expense Whole Life' },
    { first: 'Steven', last: 'Brooks', carrier: 'AFL', agent: 'AGT-003', outcome: 'DECLINED', sub: 30, product: 'Final Expense Whole Life', noReason: true },
    { first: 'Karen', last: 'Wells', carrier: 'CBG', agent: 'AGT-004', outcome: 'ISSUED_NOT_PAID', sub: 34, product: 'Final Expense Whole Life' },
    { first: 'Gary', last: 'Ortiz', carrier: 'ETH', agent: 'AGT-005', outcome: 'PENDING_UW', sub: 26, product: 'Final Expense Whole Life', unchecked: true },
  ];
  for (let n = 0; n < count; n++) {
    const f = forced[n];
    let first, last;
    do { first = f?.first || pick(r, FIRST); last = f?.last || pick(r, LAST); } while (!f && usedNames.has(`${first} ${last}`));
    usedNames.add(`${first} ${last}`);
    const carrier = f ? CARRIERS.find((c) => c.code === f.carrier) : weighted(r, CARRIERS.map((c) => [c, c.weight]));
    const agent = f ? AGENTS.find((a) => a.id === f.agent) : weighted(r, AGENTS.map((a, i) => [a, [22, 20, 16, 16, 14, 12][i]]));
    let outcome = f?.outcome || weighted(r, OUTCOMES);
    const pendingLike = ['APP_SUBMITTED', 'PENDING_UW', 'REQUIREMENTS_NEEDED', 'APPROVED'].includes(outcome);
    const subAgo = f?.sub ?? (pendingLike ? 1 + Math.floor(Math.pow(r(), 1.4) * 45) : outcome === 'ISSUED_NOT_PAID' ? 18 + Math.floor(r() * 30) : 8 + Math.floor(r() * 140));
    const submitted = daysAgo(subAgo, today);
    const product = f?.product || carrier.products[Math.floor(r() * carrier.products.length)];
    const fe = /Final Expense/.test(product);
    const faceAmt = fe ? pick(r, [5000, 7500, 10000, 10000, 15000, 15000, 20000, 25000, 30000]) : pick(r, [100000, 150000, 250000, 250000, 500000, 750000, 1000000]);
    const premium = Math.round((fe ? faceAmt * (0.045 + r() * 0.04) : faceAmt * (0.008 + r() * 0.012)) * 100) / 100;
    const decision = min(addDays(submitted, 6 + Math.floor(r() * 30)), today);
    const issue = min(addDays(decision, 1 + Math.floor(r() * 6)), today);
    const t = {
      seq: n, first, last, carrier: carrier.code, agentId: agent.id, writingNo: writing[carrier.code][agent.id], product, face: faceAmt, premium,
      appNo: `${carrier.code}A${String(700000 + n * 13).padStart(7, '0')}`,
      policyNo: null, submitted: iso(submitted), outcome, statusDate: iso(decision), issueDate: null, effectiveDate: null, deliveryDate: null,
      premiumStatus: null, premiumDate: null, reqs: [], reason: null, uwClass: null, state: pick(r, STATES),
      dob: iso(daysAgo(365 * (25 + Math.floor(r() * 45)) + Math.floor(r() * 365))),
      email: `${first}.${last}${n}@example.com`.toLowerCase(), phone: `555-${String(200 + Math.floor(r() * 700)).padStart(3, '0')}-${String(1000 + Math.floor(r() * 8999))}`,
      updatedAt: null,
    };
    if (['LEAD', 'APP_STARTED'].includes(outcome)) { t.submitted = null; t.statusDate = iso(daysAgo(Math.floor(r() * 20), today)); }
    if (outcome === 'APP_SUBMITTED') t.statusDate = t.submitted;
    if (!['LEAD', 'APP_STARTED', 'APP_SUBMITTED'].includes(outcome)) t.policyNo = `${carrier.code}${String(81000000 + n * 7919).slice(0, 8)}`;
    if (['PENDING_UW', 'REQUIREMENTS_NEEDED'].includes(outcome)) { t.statusDate = iso(min(addDays(submitted, 2 + Math.floor(r() * 5)), today)); t.uwStatus = 'In underwriting review'; }
    // Requirements
    const reqCount = outcome === 'REQUIREMENTS_NEEDED' ? 1 + Math.floor(r() * 3) : ['PENDING_UW', 'APPROVED'].includes(outcome) ? (r() < 0.3 ? 1 : 0) : 0;
    const usedCats = new Set();
    for (let k = 0; k < reqCount + 1; k++) {
      // Simplified-issue final expense rarely orders exams, labs or financials; IUL can need any of them.
      const pool = fe ? REQS.filter((x) => !['exam', 'labs', 'financial', 'aps'].includes(x.cat)) : REQS;
      let q; do { q = pick(r, pool); } while (usedCats.has(q.cat) && usedCats.size < pool.length);
      usedCats.add(q.cat);
      const ordered = iso(min(addDays(submitted, 1 + Math.floor(r() * 8)), today));
      const isOpen = k < reqCount && outcome === 'REQUIREMENTS_NEEDED';
      t.reqs.push({ ...q, description: q.text(r), status: isOpen ? 'open' : 'received', ordered, received: isOpen ? null : iso(min(addDays(new Date(ordered), 3 + Math.floor(r() * 9)), today)) });
    }
    if (outcome === 'PENDING_UW') t.reqs = t.reqs.map((q) => ({ ...q, status: 'received', received: q.received || iso(today) }));
    const classes = fe ? ['Level', 'Level', 'Level', 'Graded', 'Modified'] : ['Preferred Plus', 'Preferred', 'Standard Plus', 'Standard', 'Standard', 'Table 2', 'Table 4'];
    if (['APPROVED', 'ISSUED_NOT_PAID', 'ISSUED_PAID_NOT_INFORCE', 'PAID_IN_FORCE', 'CANCELED', 'NOT_TAKEN'].includes(outcome)) t.uwClass = pick(r, classes);
    if (outcome === 'APPROVED') t.rated = /Table|Graded|Modified/.test(t.uwClass);
    if (['ISSUED_NOT_PAID', 'ISSUED_PAID_NOT_INFORCE', 'PAID_IN_FORCE', 'CANCELED', 'NOT_TAKEN'].includes(outcome)) {
      t.issueDate = iso(issue); t.effectiveDate = iso(issue); t.statusDate = iso(issue);
    }
    if (outcome === 'ISSUED_NOT_PAID') { t.premiumStatus = 'not_received'; t.issueDate = iso(min(addDays(submitted, 15), daysAgo(3 + Math.floor(r() * 20), today))); t.effectiveDate = t.issueDate; t.statusDate = t.issueDate; }
    if (outcome === 'ISSUED_PAID_NOT_INFORCE') { t.premiumStatus = 'received'; t.premiumDate = iso(min(addDays(issue, 2), today)); }
    if (['PAID_IN_FORCE', 'CANCELED'].includes(outcome)) {
      t.premiumStatus = 'received'; t.premiumDate = iso(min(addDays(issue, 3 + Math.floor(r() * 7)), today));
      t.deliveryDate = t.premiumDate; t.statusDate = t.premiumDate;
    }
    if (outcome === 'CANCELED') { t.reason = pick(r, CANCEL); t.statusDate = iso(min(addDays(new Date(t.deliveryDate), 20 + Math.floor(r() * 40)), today)); }
    // Ongoing premium (monthly bank draft) for policies in force or lapsed. A separate deterministic roll keeps other cases unchanged.
    if (outcome === 'PAID_IN_FORCE') {
      const roll = ((n * 2654435761) % 1000) / 1000;
      t.ongoing = roll < 0.8 ? 'current' : roll < 0.92 ? 'grace_period' : 'past_due';
      const spread = (n * 7919) % 23;
      const off = t.ongoing === 'current' ? 3 + spread : t.ongoing === 'grace_period' ? -(3 + (spread % 27)) : -(32 + (spread % 14));
      t.paidTo = iso(addDays(today, off));
    }
    if (outcome === 'CANCELED') { t.ongoing = 'lapsed'; t.paidTo = t.deliveryDate ? iso(addDays(new Date(t.deliveryDate), 30)) : null; }
    if (outcome === 'NOT_TAKEN') { t.reason = pick(r, NOT_TAKEN); t.premiumStatus = 'not_received'; t.statusDate = iso(min(addDays(issue, 30 + Math.floor(r() * 20)), today)); }
    if (outcome === 'DECLINED') t.reason = f?.noReason ? null : (f?.reason || pick(r, DECLINE));
    if (outcome === 'POSTPONED') t.reason = pick(r, POSTPONE);
    if (outcome === 'WITHDRAWN') { t.reason = pick(r, WITHDRAW); t.incomplete = /incomplete/.test(t.reason); }
    // Carriers touch open cases often; closed ones keep the date of their last status change.
    const touched = pendingLike || outcome === 'ISSUED_NOT_PAID' ? iso(min(daysAgo(Math.floor(r() * (r() < 0.8 ? 6 : 20)), today), today)) : t.statusDate;
    const touchDate = touched < (t.submitted || touched) ? t.submitted : touched;
    t.updatedAt = `${touchDate}T${String(8 + Math.floor(r() * 10)).padStart(2, '0')}:${String(Math.floor(r() * 60)).padStart(2, '0')}:00Z`;
    // CRM drift (what the agency's CRM currently says)
    // Most open and recent cases have been checked in the carrier portal by a CSR; some are due.
    const roll = r();
    t.portalChecked = !['LEAD', 'APP_STARTED'].includes(outcome) && !f?.unchecked && (!!f || roll < 0.85);
    const hasCarrierData = t.portalChecked;
    const x = r();
    t.crmDrift = !hasCarrierData ? 'exact' : x < 0.6 ? 'exact' : x < 0.84 ? 'behind' : x < 0.91 ? 'missing_policy_no' : x < 0.96 ? 'conflict' : 'exact';
    if (f) t.crmDrift = n === 5 ? 'conflict' : 'exact';
    policies.push(t);
  }
  return { policies, writing, today: iso(today) };
}

const CRM_STAGE = { LEAD: 'Lead', APP_STARTED: 'App Started', APP_SUBMITTED: 'Submitted', PENDING_UW: 'Underwriting', REQUIREMENTS_NEEDED: 'Reqs Out', APPROVED: 'Approved',
  ISSUED_NOT_PAID: 'Issued', ISSUED_PAID_NOT_INFORCE: 'Issued', PAID_IN_FORCE: 'Placed/Paid', DECLINED: 'Declined', POSTPONED: 'Declined', WITHDRAWN: 'Withdrawn', NOT_TAKEN: 'NTO', CANCELED: 'Cancelled' };
const BEHIND = { Underwriting: 'Submitted', 'Reqs Out': 'Underwriting', Approved: 'Underwriting', Issued: 'Approved', 'Placed/Paid': 'Issued', Declined: 'Underwriting', Withdrawn: 'Reqs Out', NTO: 'Issued', Cancelled: 'Placed/Paid', Submitted: 'App Started' };

export function crmRecord(t) {
  let stage = CRM_STAGE[t.outcome];
  let policyNo = t.policyNo, issued = t.issueDate;
  if (t.crmDrift === 'behind') stage = BEHIND[stage] || stage;
  if (t.crmDrift === 'missing_policy_no') policyNo = null;
  if (t.crmDrift === 'conflict') {
    if (t.outcome === 'ISSUED_NOT_PAID') stage = 'Placed/Paid';
    else if (issued) issued = iso(addDays(new Date(issued), -9));
    else stage = 'Approved';
  }
  // CRM records only know the policy number once the agency typed it in; pending apps usually have only the app number.
  const crmUpdated = new Date(new Date(t.updatedAt).getTime() - (t.crmDrift === 'behind' ? 6 * 86_400_000 : 0)).toISOString();
  return {
    id: `OPP-${String(10000 + t.seq)}`,
    contact: { id: `CON-${String(50000 + t.seq)}`, first_name: t.first, last_name: t.last, email: t.email, phone: t.phone, dob: t.dob, state: t.state },
    owner: { email: `${['mike', 'sarah', 'david', 'jessica', 'robert', 'emily'][Number(t.agentId.slice(-1)) - 1]}@demo-agency.test`, name: AGENTS.find((a) => a.id === t.agentId).name },
    fields: {
      carrier: CARRIERS.find((c) => c.code === t.carrier).name, carrier_code: t.carrier, product: t.product, policy_no: policyNo, app_no: t.submitted ? t.appNo : null,
      stage, face: t.face, annual_premium: t.premium, submitted_on: t.submitted, issued_on: ['Issued', 'Placed/Paid', 'Cancelled', 'NTO'].includes(stage) ? issued : null,
      effective_on: ['Placed/Paid', 'Cancelled'].includes(stage) ? t.effectiveDate : null, carrier_status: null, carrier_status_note: null, carrier_last_update: null,
      notes: '',
    },
    updated_at: crmUpdated,
  };
}

// What a CSR records after looking a case up in the carrier's agent portal. The portal wording
// below is sample text for the sandbox; real entries hold whatever the carrier's portal says.
const PORTAL_WORDING = { APP_SUBMITTED: 'Application Received', PENDING_UW: 'Pending - Underwriting', REQUIREMENTS_NEEDED: 'Pending - Requirements Outstanding',
  APPROVED: 'Approved', ISSUED_NOT_PAID: 'Issued - Awaiting Premium', ISSUED_PAID_NOT_INFORCE: 'Issued - Pending Delivery', PAID_IN_FORCE: 'Active / In Force',
  DECLINED: 'Declined', POSTPONED: 'Postponed', WITHDRAWN: 'Withdrawn', NOT_TAKEN: 'Not Taken', CANCELED: 'Lapsed' };
const STD_FOR = { ISSUED_PAID_NOT_INFORCE: 'ISSUED', POSTPONED: 'DECLINED', ISSUED_NOT_PAID: 'ISSUED' };
const CSRS = ['Carlos Diaz'];

export function portalEntry(t) {
  const checked = t.updatedAt;
  const e = {
    crmRecordId: `OPP-${String(10000 + t.seq)}`, carrier: t.carrier, enteredBy: CSRS[0], checkedAt: checked,
    statusRaw: t.outcome === 'WITHDRAWN' && t.incomplete ? 'Closed - Incomplete' : PORTAL_WORDING[t.outcome],
    stdStatus: STD_FOR[t.outcome] || t.outcome, statusDate: t.statusDate, policyNumber: t.policyNo || undefined, applicationNumber: t.appNo,
    underwritingClass: t.uwClass || undefined, issueDate: t.issueDate || undefined, effectiveDate: t.effectiveDate || undefined, deliveryDate: t.deliveryDate || undefined,
    requirements: t.reqs.map((q) => ({ description: q.description, status: q.status === 'open' ? 'outstanding' : 'received', responsible: q.resp, orderedDate: q.ordered, receivedDate: q.received })),
  };
  if (t.premiumStatus) e.firstPremium = { status: t.premiumStatus, date: t.premiumDate, amount: t.premium };
  if (t.ongoing) { e.premiumStatus = t.ongoing; if (t.paidTo) e.paidToDate = t.paidTo; }
  if (t.outcome === 'DECLINED') { e.decisionType = 'declined'; if (t.reason) e.decisionReason = t.reason; }
  if (t.outcome === 'POSTPONED') { e.decisionType = 'postponed'; e.decisionReason = t.reason; }
  if (t.outcome === 'APPROVED' && t.rated) e.decisionType = 'rated';
  if (t.outcome === 'CANCELED') e.cancellationReason = t.reason;
  if (['WITHDRAWN', 'NOT_TAKEN'].includes(t.outcome)) e.withdrawalReason = t.reason;
  if (t.outcome === 'ISSUED_NOT_PAID') e.actionRequired = 'Deliver policy and collect initial premium.';
  return e;
}

/** Writes the sandbox CRM (PolicyTek stand-in) and the CSR portal entries to disk. Returns credentials for the vault. */
export function writeSandbox(g) {
  fs.rmSync(SANDBOX_DIR, { recursive: true, force: true });
  fs.mkdirSync(SANDBOX_DIR, { recursive: true });
  fs.writeFileSync(path.join(SANDBOX_DIR, 'crm.json'), JSON.stringify({ opportunities: g.policies.map(crmRecord) }, null, 1));
  fs.writeFileSync(path.join(SANDBOX_DIR, 'portal-entries.json'), JSON.stringify(g.policies.filter((t) => t.portalChecked).map(portalEntry), null, 1));
  const creds = { crmToken: crypto.randomBytes(24).toString('base64url') };
  fs.writeFileSync(path.join(SANDBOX_DIR, 'credentials.json'), JSON.stringify(creds), { mode: 0o600 });
  return creds;
}
