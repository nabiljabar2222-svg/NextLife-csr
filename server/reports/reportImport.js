// Carrier report upload: a CSR downloads a pending / in-force report from a carrier's agent
// portal (CSV or Excel) and uploads it. The app finds the columns, matches each row to a
// policy by policy or application number, turns the carrier's status into a standard status,
// and shows a preview. Nothing changes until the CSR applies it. The column choices and
// status translations are remembered per carrier, so the next upload needs no setup.
import crypto from 'node:crypto';
import { readSheet } from 'read-excel-file/node';
import { all, get, run, nowIso } from '../db/index.js';
import { parseCsvRows } from '../carriers/csv.js';
import { getCarrier, adapterFor } from '../carriers/registry.js';
import { ingestPortalEntry } from '../sync/carrierSync.js';
import { storeDocument } from '../documents.js';
import { audit } from '../audit/audit.js';
import { STATUS, STATUS_RANK, STATUS_LABEL, isStatus } from '../normalization/statuses.js';

export const FIELDS = {
  policyNumber: { label: 'Policy number', re: /^(policy|contract|certificate)\s*(#|no\.?|num(ber)?|id)?$|policy\s*(#|no|num)/i },
  applicationNumber: { label: 'Application number', re: /^app(lication)?\s*(#|no\.?|num(ber)?|id)$|application\s*(#|no|num|id)|case\s*(#|no|num|id)/i },
  status: { label: 'Status', re: /^(case |policy |app(lication)? )?status$|^stage$|^current status$|status description/i },
  insured: { label: 'Insured name', re: /insured|applicant|client|owner name|^name$/i },
  statusDate: { label: 'Status date', re: /status date|last (updated|activity)|as of|updated/i },
  issueDate: { label: 'Issue date', re: /issue(d)? date/i },
  paidToDate: { label: 'Paid-to date', re: /paid[- ]?to|^ptd$/i },
  premiumStatus: { label: 'Premium / billing status', re: /(premium|billing|payment) status/i },
  requirements: { label: 'Requirements / notes', re: /requirement|outstanding|pending items|notes|comments|action/i },
};
const STATUS_WORDS = [
  [/not taken|\bntu\b/i, STATUS.NOT_TAKEN],
  [/lapse/i, STATUS.CANCELED, 'lapsed'],
  [/cancel|terminat|surrender/i, STATUS.CANCELED],
  [/declin|reject|postpone|adverse/i, STATUS.DECLINED],
  [/withdr|incomplete|closed/i, STATUS.WITHDRAWN],
  [/in ?force|^active$|^paid$/i, STATUS.PAID_IN_FORCE],
  [/issued.*(not paid|unpaid|pending (delivery|payment))|pending delivery|delivery req/i, STATUS.ISSUED_NOT_PAID],
  [/issued/i, STATUS.ISSUED],
  [/approv/i, STATUS.APPROVED],
  [/requirement|amendment|outstanding|missing|aps\b/i, STATUS.REQUIREMENTS_NEEDED],
  [/underwrit|review|pending|evaluation/i, STATUS.PENDING_UW],
  [/received|submitted|new business|^new$/i, STATUS.APP_SUBMITTED],
];
const PREMIUM_WORDS = [[/lapse/i, 'lapsed'], [/past ?due|overdue|delinquent|returned|nsf/i, 'past_due'], [/grace/i, 'grace_period'], [/current|paid|active|in ?force/i, 'current']];
const PREMIUM = ['current', 'grace_period', 'past_due', 'lapsed'];
const sessions = new Map(); // token -> parsed upload (kept 30 minutes, for this user only)
const TTL = 30 * 60_000;

const txt = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? '' : String(v).trim());
function toDate(v) {
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(v);
  if (m) { const y = m[3].length === 2 ? `20${m[3]}` : m[3]; return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`; }
  return null;
}
export function guessStatus(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  for (const [re, std, prem] of STATUS_WORDS) if (re.test(s)) return { std, premiumStatus: prem || null };
  return null;
}
const guessPremium = (raw) => { for (const [re, k] of PREMIUM_WORDS) if (re.test(String(raw || ''))) return k; return null; };

async function readTable(buffer, filename) {
  let rows;
  if (/\.xlsx$/i.test(filename)) rows = (await readSheet(buffer)).map((r) => r.map(txt));
  else if (/\.(csv|txt)$/i.test(filename)) rows = parseCsvRows(buffer.toString('utf8')).map((r) => r.map(txt));
  else throw Object.assign(new Error('Upload the report as .csv or .xlsx (in Excel: File › Save As › CSV or Excel Workbook).'), { status: 400 });
  // Reports often start with a title block: the header is the first row that names a policy/status column.
  const hIdx = rows.slice(0, 15).findIndex((r) => r.filter((c) => Object.values(FIELDS).some((f) => f.re.test(c))).length >= 2);
  if (hIdx < 0) throw Object.assign(new Error('Could not find the column headings (policy number, status…) in the first rows of this file.'), { status: 400 });
  const headers = rows[hIdx].map((h, i) => h || `Column ${i + 1}`);
  const data = rows.slice(hIdx + 1).filter((r) => r.some((c) => c)).slice(0, 5000);
  return { headers, data };
}

function guessMapping(headers, saved) {
  const m = {};
  for (const [k, f] of Object.entries(FIELDS)) {
    if (saved?.[k] && headers.includes(saved[k])) { m[k] = saved[k]; continue; }
    const used = new Set(Object.values(m));
    // "Premium status" must not be taken as the case status.
    const h = headers.find((x) => !used.has(x) && f.re.test(x) && !(k === 'status' && /premium|billing|payment/i.test(x)));
    if (h) m[k] = h;
  }
  return m;
}

function carrierSettings(c) { return JSON.parse(c.settings_json || '{}'); }

function buildPreview(sess, mapping, statusMap) {
  const col = Object.fromEntries(Object.entries(mapping).filter(([, h]) => h).map(([k, h]) => [k, sess.headers.indexOf(h)]));
  const val = (r, k) => (col[k] >= 0 ? r[col[k]] : '');
  const rows = [];
  const unknown = new Map();
  sess.data.forEach((r, i) => {
    const ref = val(r, 'policyNumber') || val(r, 'applicationNumber');
    if (!ref && !val(r, 'status')) return;
    const refs = [val(r, 'policyNumber'), val(r, 'applicationNumber')].filter(Boolean).map((x) => x.toUpperCase());
    const policy = refs.length ? get(`SELECT p.id, p.std_status, p.premium_status, p.action_required, p.paid_to_date, p.policy_number, p.application_number, c.first_name, c.last_name
      FROM policies p JOIN clients c ON c.id = p.client_id WHERE p.carrier_id = ? AND (upper(p.policy_number) IN (${refs.map(() => '?').join(',')}) OR upper(p.application_number) IN (${refs.map(() => '?').join(',')}))`,
    [sess.carrierId, ...refs, ...refs]) : null;
    const raw = val(r, 'status');
    const key = raw.toLowerCase();
    const mapped = statusMap[key] ? { std: statusMap[key], premiumStatus: null } : guessStatus(raw);
    if (raw && !mapped) unknown.set(key, raw);
    const prem = val(r, 'premiumStatus') ? guessPremium(val(r, 'premiumStatus')) : mapped?.premiumStatus || null;
    const row = { rowNo: i + 1, ref, insured: val(r, 'insured'), rawStatus: raw, newStatus: mapped?.std || null, newStatusLabel: mapped ? STATUS_LABEL[mapped.std] : null,
      guessed: !!(mapped && !statusMap[key]), premiumStatus: prem, paidToDate: toDate(val(r, 'paidToDate')), issueDate: toDate(val(r, 'issueDate')),
      statusDate: toDate(val(r, 'statusDate')), requirements: val(r, 'requirements').slice(0, 500) || null,
      policy: policy ? { id: policy.id, client: `${policy.first_name} ${policy.last_name}`, number: policy.policy_number || policy.application_number,
        status: policy.std_status, statusLabel: STATUS_LABEL[policy.std_status], premiumStatus: policy.premium_status } : null };
    // Same rule as the status engine: underwriting with requirements still open on file stays "Requirements Needed".
    if (policy && row.newStatus === STATUS.PENDING_UW
      && get(`SELECT 1 AS x FROM requirements WHERE policy_id = ? AND status = 'outstanding' LIMIT 1`, [policy.id])) {
      row.newStatus = STATUS.REQUIREMENTS_NEEDED; row.newStatusLabel = STATUS_LABEL[STATUS.REQUIREMENTS_NEEDED]; row.note = 'Requirements are still open on file';
    }
    if (!policy) row.change = 'unmatched';
    else if (!row.newStatus) row.change = 'unknown_status';
    else if (STATUS_RANK[row.newStatus] < STATUS_RANK[policy.std_status] && STATUS_RANK[policy.std_status] < 9) row.change = 'backward';
    else if (row.newStatus === policy.std_status && (!prem || prem === policy.premium_status)
      && (!row.requirements || row.requirements === policy.action_required) && (!row.paidToDate || row.paidToDate === policy.paid_to_date)) row.change = 'same';
    else row.change = STATUS_RANK[row.newStatus] === 9 && row.newStatus !== policy.std_status ? 'adverse' : 'update';
    row.include = ['update', 'adverse'].includes(row.change);
    rows.push(row);
  });
  const counts = rows.reduce((a, r) => ({ ...a, [r.change]: (a[r.change] || 0) + 1 }), {});
  return { rows, counts, unknownStatuses: [...unknown.values()] };
}

function getSession(token, user) {
  const s = sessions.get(token);
  if (!s || s.userId !== user.id || s.expires < Date.now()) { sessions.delete(token); return null; }
  return s;
}

export async function previewReport({ carrierId, buffer, filename }, user) {
  for (const [k, v] of sessions) if (v.expires < Date.now()) sessions.delete(k);
  const carrier = getCarrier(carrierId);
  if (!carrier) return { status: 404, error: 'Choose the carrier this report is from.' };
  if (!adapterFor(carrier).manual) return { status: 400, error: `${carrier.name} has a data connection; its updates arrive automatically.` };
  let t;
  try { t = await readTable(buffer, filename); } catch (e) { return { status: e.status || 400, error: e.message }; }
  const st = carrierSettings(carrier);
  const token = crypto.randomBytes(16).toString('hex');
  const sess = { userId: user.id, carrierId: carrier.id, filename, buffer, headers: t.headers, data: t.data, expires: Date.now() + TTL };
  sessions.set(token, sess);
  const mapping = guessMapping(t.headers, st.reportMapping);
  const statusMap = st.reportStatusMap || {};
  return { token, carrier: carrier.name, filename, headers: t.headers, fields: Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f.label])),
    mapping, statusMap, remembered: !!st.reportMapping, ...buildPreview(sess, mapping, statusMap) };
}

function cleanMaps(sess, mapping, statusMap) {
  const m = {};
  for (const k of Object.keys(FIELDS)) if (mapping?.[k] && sess.headers.includes(mapping[k])) m[k] = mapping[k];
  const sm = {};
  for (const [k, v] of Object.entries(statusMap || {})) if (isStatus(v) && v !== 'UNMAPPED') sm[String(k).toLowerCase().slice(0, 120)] = v;
  return { m, sm };
}

export function repreviewReport(token, { mapping, statusMap }, user) {
  const sess = getSession(token, user);
  if (!sess) return { status: 410, error: 'This upload expired. Upload the file again.' };
  const { m, sm } = cleanMaps(sess, mapping, statusMap);
  if (!m.policyNumber && !m.applicationNumber) return { status: 400, error: 'Choose the column with the policy or application number.' };
  return { token, mapping: m, statusMap: sm, ...buildPreview(sess, m, sm) };
}

export async function applyReport(token, { mapping, statusMap, include }, user) {
  const sess = getSession(token, user);
  if (!sess) return { status: 410, error: 'This upload expired. Upload the file again.' };
  const { m, sm } = cleanMaps(sess, mapping, statusMap);
  if (!m.policyNumber && !m.applicationNumber) return { status: 400, error: 'Choose the column with the policy or application number.' };
  if (!m.status) return { status: 400, error: 'Choose the column with the case status.' };
  const preview = buildPreview(sess, m, sm);
  const chosen = new Set((include || []).map(Number));
  const doc = storeDocument({ buffer: sess.buffer, filename: sess.filename, mime: null, carrierId: sess.carrierId, user });
  const stats = { updated: 0, skipped: 0, failed: 0, errors: [] };
  for (const r of preview.rows) {
    if (!chosen.has(r.rowNo) || !r.policy || !r.newStatus || r.change === 'same') { stats.skipped++; continue; }
    const entry = { statusRaw: r.rawStatus.slice(0, 200), stdStatus: r.newStatus };
    if (r.premiumStatus && PREMIUM.includes(r.premiumStatus)) entry.premiumStatus = r.premiumStatus;
    if (r.paidToDate) entry.paidToDate = r.paidToDate;
    if (r.issueDate) entry.issueDate = r.issueDate;
    if (r.statusDate) entry.statusDate = r.statusDate;
    if (r.requirements) entry.actionRequired = r.requirements;
    try { await ingestPortalEntry(r.policy.id, entry, { enteredBy: user.name, trigger: 'report', via: 'report' }); stats.updated++; }
    catch (e) { stats.failed++; stats.errors.push({ rowNo: r.rowNo, error: e.message }); }
  }
  const carrier = getCarrier(sess.carrierId);
  const st = { ...carrierSettings(carrier), reportMapping: m, reportStatusMap: { ...(carrierSettings(carrier).reportStatusMap || {}), ...sm } };
  run('UPDATE carriers SET settings_json = ? WHERE id = ?', [JSON.stringify(st), carrier.id]);
  sessions.delete(token);
  stats.unmatched = preview.rows.filter((r) => r.change === 'unmatched').map((r) => ({ rowNo: r.rowNo, ref: r.ref, insured: r.insured, rawStatus: r.rawStatus }));
  audit({ user, action: 'carrier.report_apply', resourceType: 'carrier', resourceId: carrier.code,
    details: { filename: sess.filename, documentId: doc.id, rows: preview.rows.length, updated: stats.updated, skipped: stats.skipped, failed: stats.failed, unmatched: stats.unmatched.length } });
  return { ok: true, carrier: carrier.name, ...stats };
}

/** Demo only: a made-up pending report for one carrier, built from the demo's open cases. */
export function sampleReport(carrierId) {
  const c = getCarrier(carrierId);
  const ps = all(`SELECT p.*, cl.first_name, cl.last_name FROM policies p JOIN clients cl ON cl.id = p.client_id
    WHERE p.carrier_id = ? AND p.std_status IN ('APP_SUBMITTED','PENDING_UW','REQUIREMENTS_NEEDED','APPROVED','ISSUED','ISSUED_NOT_PAID')
      AND (p.policy_number IS NOT NULL OR p.application_number IS NOT NULL) ORDER BY p.id LIMIT 12`, [c.id]);
  const NEXT = { APP_SUBMITTED: 'Underwriting Review', PENDING_UW: 'Approved - Pending Issue', REQUIREMENTS_NEEDED: 'Pending - Requirements Outstanding', APPROVED: 'Issued', ISSUED: 'Issued - Pending Delivery', ISSUED_NOT_PAID: 'Inforce' };
  const today = new Date();
  const d = (n) => { const x = new Date(today - n * 864e5); return `${x.getMonth() + 1}/${x.getDate()}/${x.getFullYear()}`; };
  const lines = [[`${c.name} - Pending Business Report (SAMPLE, made-up data)`], [`Run date: ${d(0)}`], [],
    ['Policy Number', 'Insured Name', 'Case Status', 'Status Date', 'Outstanding Requirements', 'Paid To Date']];
  ps.forEach((p, i) => {
    const status = i === 2 ? 'Suspended - Home Office Hold' : NEXT[p.std_status];
    lines.push([p.policy_number || p.application_number, `${p.last_name}, ${p.first_name}`, status, d(i % 4),
      status.includes('Requirements') ? 'Signed amendment; HIPAA authorization' : '', status === 'Inforce' ? d(-30) : '']);
  });
  lines.push(['ZZ99999999', 'Sample, Unknown', 'Approved', d(1), '', '']);
  return { filename: `${c.code}-pending-report-sample.csv`, csv: lines.map((r) => r.map((v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',')).join('\r\n') };
}
