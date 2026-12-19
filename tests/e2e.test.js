// End-to-end: boots the server against the sandbox CRM/carriers in a throwaway data folder,
// then checks access control, CRM write safety, the assistant and the audit trail over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'DemoAgency!2026';
let server;

before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csr-e2e-'));
  server = spawn(process.execPath, ['--no-warnings', 'server/index.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, SCHEDULER_ENABLED: 'false', LOGIN_RATE_LIMIT: '500', DEMO_MODE: 'true', AI_PROVIDER_APPROVED: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 20000);
    server.stdout.on('data', (d) => { if (String(d).includes('ready')) { clearTimeout(t); resolve(); } });
    server.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
});
after(() => server?.kill());

const csrCookie = async (c) => c.cookie();
function client() {
  let cookie = '';
  const call = async (method, p, body, headers = { 'X-Requested-With': 'agency-csr' }) => {
    const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', cookie, ...headers }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  call.cookie = () => cookie;
  call.login = async (email) => {
    const l = await call('POST', '/api/auth/login', { email, password: PASSWORD });
    assert.equal(l.status, 200); assert.equal(l.body.mfaRequired, true);
    const pre = await call('GET', '/api/policies');
    assert.equal(pre.status, 401, 'password alone must not grant access');
    const { code } = (await call('GET', '/api/auth/demo-mfa')).body;
    assert.equal((await call('POST', '/api/auth/mfa', { code })).status, 200);
    return call;
  };
  return call;
}

test('wrong password is rejected; MFA is required', async () => {
  const c = client();
  assert.equal((await c('POST', '/api/auth/login', { email: 'owner@demo-agency.test', password: 'nope' })).status, 401);
  await c.login('owner@demo-agency.test');
});

test('mutations without the CSRF header are refused', async () => {
  const c = await client().login('csr@demo-agency.test');
  const r = await c('POST', '/api/chat', { message: 'hi' }, {});
  assert.equal(r.status, 403);
});

test('an agent sees only their own book', async () => {
  const owner = await client().login('owner@demo-agency.test');
  const mike = await client().login('mike@demo-agency.test');
  const all = (await owner('GET', '/api/policies?limit=1000')).body.rows;
  const mine = (await mike('GET', '/api/policies?limit=1000')).body.rows;
  assert.ok(mine.length > 0 && mine.length < all.length);
  assert.ok(mine.every((p) => p.agentId === 'AGT-001'));
  const other = all.find((p) => p.agentId !== 'AGT-001');
  assert.equal((await mike('GET', `/api/policies/${other.id}`)).status, 404);
  assert.equal((await mike('GET', `/api/policies?agentId=${other.agentId}`)).status, 403);
  const chat = await mike('POST', '/api/chat', { message: 'Show pending applications for Agent Sarah' });
  assert.match(chat.body.text, /No agent matching/);
  const notes = (await mike('GET', '/api/notifications')).body.items;
  for (const n of notes.filter((x) => x.policy_id)) assert.equal((await mike('GET', `/api/policies/${n.policy_id}`)).status, 200, 'notification about another agent\'s client');
});

test('an agent cannot write to the CRM', async () => {
  const mike = await client().login('mike@demo-agency.test');
  const p = (await mike('GET', '/api/policies?hasDiscrepancy=1')).body.rows[0];
  if (p) assert.equal((await mike('POST', `/api/policies/${p.id}/propose-crm-update`, {})).status, 403);
});

test('search finds clients by full name', async () => {
  const c = await client().login('owner@demo-agency.test');
  const r = (await c('GET', '/api/policies?q=Karen%20Wells')).body;
  assert.ok(r.total >= 1);
  assert.ok(r.rows.every((x) => x.client === 'Karen Wells'));
});

test('CRM update: proposal writes nothing, confirmation is verified, old value kept, replay refused', async () => {
  const csr = await client().login('csr@demo-agency.test');
  const p = (await csr('GET', '/api/policies?q=Karen%20Wells')).body.rows[0];
  const before = (await csr('GET', `/api/policies/${p.id}`)).body;
  const conflict = before.discrepancies.find((d) => d.status === 'open' && d.kind === 'conflict');
  assert.ok(conflict, 'seed data should include a CRM/carrier conflict for Karen Wells');
  const action = (await csr('POST', `/api/policies/${p.id}/propose-crm-update`, {})).body;
  assert.ok(action.id);
  const still = (await csr('GET', `/api/policies/${p.id}`)).body;
  assert.equal(still.status.crmRaw, before.status.crmRaw, 'a proposal must not change the CRM');
  const done = (await csr('POST', `/api/actions/${action.id}`, { decision: 'confirm' })).body;
  assert.equal(done.status, 'executed');
  assert.equal(done.result.confirmed, true);
  const after = (await csr('GET', `/api/policies/${p.id}`)).body;
  const log = after.crmChanges.find((x) => x.field === 'stage');
  assert.equal(log.old_value, before.status.crmRaw);
  assert.equal(log.confirmed, 1);
  assert.equal(after.discrepancies.filter((d) => d.status === 'open').length, 0);
  assert.equal((await csr('POST', `/api/actions/${action.id}`, { decision: 'confirm' })).status, 409);
});

test('the assistant quotes the carrier\'s official decline reason and labels suggestions', async () => {
  const c = await client().login('owner@demo-agency.test');
  const r = (await c('POST', '/api/chat', { message: "Why didn't John Patterson's application get approved?" })).body;
  assert.match(r.text, /Official carrier decision/);
  assert.match(r.text, /abnormal liver function/);
  assert.match(r.text, /system suggestion/);
  const amb = (await c('POST', '/api/chat', { message: "Why didn't John's application get approved?" })).body;
  assert.equal(amb.display[0].type, 'clarify', 'several Johns: must ask which one');
});

test('a decline without a carrier reason is reported as unavailable, not invented', async () => {
  const c = await client().login('owner@demo-agency.test');
  const r = (await c('POST', '/api/chat', { message: "Why was Steven Brooks declined?" })).body;
  assert.match(r.text, /did not provide|no reason|not provide/i);
});

test('the overview answers "what\'s going on in my agency"', async () => {
  const c = await client().login('owner@demo-agency.test');
  const r = (await c('POST', '/api/chat', { message: "Show me everything that's going on in my agency" })).body;
  assert.match(r.text, /This month/);
  assert.ok(r.display.some((d) => d.type === 'kpis'));
});

test('audit chain is intact and records access', async () => {
  const c = await client().login('admin@demo-agency.test');
  const v = (await c('GET', '/api/admin/audit/verify')).body;
  assert.equal(v.ok, true);
  const rows = (await c('GET', '/api/admin/audit?action=crm.update')).body;
  assert.ok(rows.length >= 1);
  const mike = await client().login('mike@demo-agency.test');
  assert.equal((await mike('GET', '/api/admin/audit')).status, 403);
});

test('a CSR portal check-in updates the record, keeps who entered it, and leaves blank fields alone', async () => {
  const csr = await client().login('csr@demo-agency.test');
  const found = (await csr('GET', '/api/policies?q=Gary%20Ortiz')).body.rows;
  assert.equal(found.length, 1);
  const id = found[0].id;
  const due = (await csr('GET', '/api/portal-checks')).body;
  assert.ok(due.groups.some((g) => g.rows.some((r) => r.id === id)), 'never-checked open case is due for a portal check');

  const mike = await client().login('mike@demo-agency.test');
  assert.equal((await mike('POST', `/api/policies/${id}/carrier-entry`, { statusRaw: 'Approved', stdStatus: 'APPROVED' })).status, 403, 'agents cannot record carrier status');
  assert.equal((await csr('POST', `/api/policies/${id}/carrier-entry`, { stdStatus: 'APPROVED' })).status, 400, 'portal wording is required');
  assert.equal((await csr('POST', `/api/policies/${id}/carrier-entry`, { statusRaw: 'x', stdStatus: 'MADE_UP' })).status, 400);
  assert.equal((await csr('POST', `/api/policies/${id}/carrier-entry`, { statusRaw: 'x', stdStatus: 'PENDING_UW', statusDate: '12/01/2026' })).status, 400);

  const r1 = await csr('POST', `/api/policies/${id}/carrier-entry`, {
    statusRaw: 'Pending - Requirements Outstanding', stdStatus: 'PENDING_UW', underwritingClass: 'Level',
    requirements: [{ description: 'Phone interview with the proposed insured', status: 'outstanding', responsible: 'client', category: 'phone_interview' }],
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  let d = (await csr('GET', `/api/policies/${id}`)).body;
  assert.equal(d.status.std, 'REQUIREMENTS_NEEDED', 'pending with an outstanding requirement means Additional Requirements Needed');
  assert.equal(d.status.carrierRaw, 'Pending - Requirements Outstanding');
  assert.match(d.status.source, /portal — entered by /);
  assert.equal(d.fields.find((f) => f.key === 'underwriting_class').value, 'Level');

  // A later check-in that only fills in the status keeps everything else on file.
  assert.equal((await csr('POST', `/api/policies/${id}/carrier-entry`, { statusRaw: 'Approved', stdStatus: 'APPROVED' })).status, 200);
  d = (await csr('GET', `/api/policies/${id}`)).body;
  assert.equal(d.status.std, 'APPROVED');
  assert.equal(d.fields.find((f) => f.key === 'underwriting_class').value, 'Level', 'blank fields are not wiped');
  assert.ok(d.carrierRequirements.some((q) => /Phone interview/.test(q.description)), 'requirements on file are kept');
  const after = (await csr('GET', '/api/portal-checks')).body;
  assert.ok(!after.groups.some((g) => g.rows.some((r) => r.id === id)), 'a fresh check-in is no longer due');
  const admin = await client().login('admin@demo-agency.test');
  const log = (await admin('GET', '/api/admin/audit?action=carrier.portal_entry')).body;
  assert.ok(log.filter((a) => a.resource_id === id && a.outcome === 'success').length >= 2, 'each check-in is audited');
});

test('access requests: nothing is granted until approved; the setup link works once', async () => {
  const anon = client();
  const ask = (b) => anon('POST', '/api/auth/request-access', b);
  assert.equal((await ask({ name: 'Pat Lee', email: 'pat@example.test', role: 'csr', message: 'new hire' })).status, 200);
  const dup = await ask({ name: 'Pat Lee', email: 'pat@example.test', role: 'csr' });
  assert.equal(dup.status, 200, 'a duplicate gets the same answer (no account enumeration)');
  assert.equal((await ask({ name: 'X', email: 'owner@demo-agency.test', role: 'admin' })).status, 200, 'an existing email gets the same answer too');
  assert.equal((await ask({ name: 'X', email: 'x@example.test', role: 'owner' })).status, 400, 'owner access cannot be requested');

  const csr = await client().login('csr@demo-agency.test');
  assert.equal((await csr('GET', '/api/admin/access-requests')).status, 403, 'only owner/admin review requests');

  const owner = await client().login('owner@demo-agency.test');
  const reqs = (await owner('GET', '/api/admin/access-requests')).body.requests;
  assert.equal(reqs.filter((r) => r.email === 'pat@example.test').length, 1);
  assert.ok(!reqs.some((r) => r.email === 'owner@demo-agency.test'));
  const tom = reqs.find((r) => r.email === 'tom@demo-agency.test');
  assert.equal((await owner('POST', `/api/admin/access-requests/${tom.id}/approve`, { role: 'agent' })).status, 400, 'an agent must be linked to their agent record');
  assert.equal((await owner('POST', `/api/admin/access-requests/${tom.id}/approve`, { role: 'agent', agentId: 'AGT-001' })).status, 409, 'cannot reuse an agent record that has a login');
  const ok = await owner('POST', `/api/admin/access-requests/${tom.id}/approve`, { role: 'agent', agentId: 'AGT-007' });
  assert.equal(ok.status, 200);
  assert.equal((await owner('POST', `/api/admin/access-requests/${tom.id}/approve`, { role: 'agent', agentId: 'AGT-007' })).status, 409, 'cannot approve twice');

  const token = new URLSearchParams(ok.body.inviteLink.split('?')[1]).get('token');
  assert.equal((await anon('POST', '/api/auth/login', { email: 'tom@demo-agency.test', password: 'TomBecker!2026x' })).status, 401, 'no sign-in before setting a password');
  assert.equal((await anon('POST', '/api/auth/setup', { token, password: 'short' })).status, 400);
  assert.equal((await anon('POST', '/api/auth/setup', { token, password: 'TomBecker!2026x' })).status, 200);
  assert.equal((await anon('POST', '/api/auth/setup', { token, password: 'TomBecker!2026y' })).status, 400, 'the link works once');
  const tomLogin = await anon('POST', '/api/auth/login', { email: 'tom@demo-agency.test', password: 'TomBecker!2026x' });
  assert.equal(tomLogin.status, 200);
  assert.ok(tomLogin.body.mfaEnrollment, 'new users must enroll MFA');

  const pat = reqs.find((r) => r.email === 'pat@example.test');
  assert.equal((await owner('POST', `/api/admin/access-requests/${pat.id}/deny`, { note: 'not hiring' })).status, 200);
  const log = (await (await client().login('admin@demo-agency.test'))('GET', '/api/admin/audit?action=access.')).body.map((a) => a.action);
  assert.ok(log.includes('access.approve') && log.includes('access.deny') && log.includes('access.password_set'));
});

test('payment status is shown per policy and can be filtered, never assumed', async () => {
  const c = await client().login('owner@demo-agency.test');
  const behind = (await c('GET', '/api/policies?payment=behind')).body;
  assert.ok(behind.total > 0);
  for (const r of behind.rows) { assert.equal(r.status, 'PAID_IN_FORCE'); assert.match(r.paymentStatus, /grace|Past due/i); }
  const unpaid = (await c('GET', '/api/policies?status=ISSUED_NOT_PAID')).body.rows;
  assert.ok(unpaid.every((r) => r.paymentKey === 'first_not_received'));
  const pending = (await c('GET', '/api/policies?group=pending&limit=50')).body.rows;
  assert.ok(pending.every((r) => r.paymentKey !== 'current'), 'pending applications are never shown as paid');
  // A carrier email can report "past due" without a paid-to date, so look for a portal-entered one.
  const details = await Promise.all(behind.rows.map(async (r) => (await c('GET', `/api/policies/${r.id}`)).body));
  const d = details.find((x) => /paid to \d{4}-\d{2}-\d{2}/.test(x.payment.label));
  assert.ok(d, 'a behind policy shows its paid-to date');
  assert.match(d.fields.find((f) => f.key === 'premium_status').source, /portal — entered by|email — (read automatically|confirmed by)/);
});

test('the demo refuses real PolicyTek credentials; only owners/admins see the connection', async () => {
  const csr = await client().login('csr@demo-agency.test');
  assert.equal((await csr('GET', '/api/integrations/crm/connection')).status, 403);
  const o = await client().login('owner@demo-agency.test');
  const conn = (await o('GET', '/api/integrations/crm/connection')).body;
  assert.equal(conn.mode, 'sandbox'); assert.equal(conn.editable, false);
  const r = await o('PUT', '/api/integrations/crm/connection', { baseUrl: 'https://api.example.com/v1/', apiKey: 'real-key-123456' });
  assert.equal(r.status, 403);
  const t = (await o('POST', '/api/integrations/crm/test')).body;
  assert.equal(t.ok, true, t.message); // the sandbox stand-in answers
});

test('carrier emails: clear updates recorded automatically, adverse ones held for a person, duplicates ignored', async () => {
  const csr = await client().login('csr@demo-agency.test');
  const first = (await csr('GET', '/api/emails')).body;
  assert.equal(first.counts.applied, 4); assert.equal(first.counts.needs_review, 2); assert.equal(first.counts.no_update, 1);
  assert.ok(first.emails.find((e) => e.outcome === 'applied' && e.decision.premiumStatus === 'past_due'), 'returned-draft email marks the premium past due');

  const pending = (await csr('GET', '/api/policies?status=PENDING_UW&limit=50')).body.rows.filter((r) => r.policyNumber || r.applicationNumber);
  const [a, b] = pending;
  const ref = (p) => p.policyNumber || p.applicationNumber;
  const approve = `Subject: Case update\nFrom: New Business <nb@example.com>\n\nThe application ${ref(a)} for ${a.client} has been approved as applied. Thank you, ${a.carrier}`;
  const r1 = (await csr('POST', '/api/emails/import', { pasted: approve })).body;
  assert.equal(r1.outcome, 'applied', r1.reason);
  const det = (await csr('GET', `/api/policies/${a.id}`)).body;
  assert.equal(det.status.std, 'APPROVED');
  assert.match(JSON.stringify(det), /email — read automatically/);
  assert.equal((await csr('POST', '/api/emails/import', { pasted: approve })).body.duplicate, true);

  const decline = `Subject: Underwriting decision\n\nRe: application ${ref(b)}. We are unable to offer coverage on this application. ${b.carrier} Underwriting`;
  const r2 = (await csr('POST', '/api/emails/import', { pasted: decline })).body;
  assert.equal(r2.outcome, 'needs_review');
  assert.notEqual((await csr('GET', `/api/policies/${b.id}`)).body.status.std, 'DECLINED', 'not recorded until a person confirms');
  assert.equal((await csr('POST', `/api/emails/${r2.id}/confirm`, { policyId: b.id, stdStatus: 'DECLINED', statusRaw: 'We are unable to offer coverage on this application.' })).status, 200);
  const after = (await csr('GET', `/api/policies/${b.id}`)).body;
  assert.equal(after.status.std, 'DECLINED');
  assert.match(JSON.stringify(after), /email — confirmed by Carlos Diaz/);
  assert.equal((await csr('POST', `/api/emails/${r2.id}/confirm`, { policyId: b.id, stdStatus: 'DECLINED', statusRaw: 'x' })).status, 409);

  const junk = (await csr('POST', '/api/emails/import', { pasted: 'Join our webinar about new rates next Tuesday. Lots of great information for agents.' })).body;
  assert.equal(junk.outcome, 'no_update');
});

test('carrier emails: agents cannot see the inbox; the demo refuses a real mailbox', async () => {
  const agent = await client().login('mike@demo-agency.test');
  assert.equal((await agent('GET', '/api/emails')).status, 403);
  const o = await client().login('owner@demo-agency.test');
  const r = await o('PUT', '/api/integrations/mailbox', { host: 'imap.gmail.com', port: 993, user: 'x@gmail.com', password: 'abcd efgh ijkl mnop' });
  assert.equal(r.status, 403);
});

test('carrier report upload: preview changes nothing, apply updates matched cases, mapping is remembered', async () => {
  const csr = await client().login('csr@demo-agency.test');
  const r = await fetch(`${BASE}/api/reports/sample/CAR-AET`, { headers: { cookie: (await csrCookie(csr)) } });
  const csv = await r.text();
  assert.match(csv, /Policy Number,Insured Name,Case Status/);
  const up = async () => (await fetch(`${BASE}/api/reports/preview`, { method: 'POST', body: csv, headers: { cookie: await csrCookie(csr), 'X-Requested-With': 'agency-csr', 'Content-Type': 'text/csv', 'X-Carrier-Id': 'CAR-AET', 'X-Filename': 'aetna.csv' } })).json();
  const p = await up();
  assert.ok(p.token); assert.equal(p.mapping.policyNumber, 'Policy Number'); assert.equal(p.counts.unmatched, 1);
  const target = p.rows.find((x) => x.change === 'update');
  const before = (await csr('GET', `/api/policies/${target.policy.id}`)).body.status.std;
  assert.equal(before, target.policy.status, 'preview alone changes nothing');
  const statusMap = Object.fromEntries(p.unknownStatuses.map((u) => [u.toLowerCase(), 'PENDING_UW']));
  const a = (await csr('POST', `/api/reports/${p.token}/apply`, { mapping: p.mapping, statusMap, include: p.rows.filter((x) => x.include || x.change === 'unknown_status').map((x) => x.rowNo) })).body;
  assert.equal(a.ok, true); assert.ok(a.updated >= 1); assert.equal(a.unmatched.length, 1);
  const after = (await csr('GET', `/api/policies/${target.policy.id}`)).body;
  assert.equal(after.status.std, target.newStatus);
  assert.match(JSON.stringify(after), /report — uploaded by Carlos Diaz/);
  const again = await up();
  assert.equal(again.remembered, true); assert.equal(again.unknownStatuses.length, 0);
  assert.equal(again.counts.update || 0, 0, 'the same report again changes nothing');
  const agent = await client().login('mike@demo-agency.test');
  assert.equal((await agent('POST', `/api/reports/${again.token}/apply`, { mapping: again.mapping, include: [1] })).status, 403);
});
