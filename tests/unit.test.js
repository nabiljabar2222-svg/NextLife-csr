// Unit tests for the rules the whole system depends on: status normalization, crypto, MFA.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'csr-unit-'));
const { normalizeCarrierStatus, normalizeCrmStatus, crmStageFor } = await import('../server/normalization/normalizer.js');
const C = await import('../server/security/crypto.js');

test('issued is never treated as paid', () => {
  const r = normalizeCarrierStatus('SML', { statusRaw: 'ISSUED - PENDING DELIVERY', firstPremium: { status: 'not_received' } });
  assert.equal(r.status, 'ISSUED_NOT_PAID');
  const unknown = normalizeCarrierStatus('SML', { statusRaw: 'ISSUED - PENDING DELIVERY' });
  assert.equal(unknown.status, 'ISSUED');
  assert.match(unknown.statusNote, /cannot be confirmed/);
});

test('paid is not in force unless the carrier says so', () => {
  const r = normalizeCarrierStatus('SML', { statusRaw: 'ISSUED - PENDING DELIVERY', firstPremium: { status: 'received' } });
  assert.equal(r.status, 'ISSUED');
  assert.match(r.statusNote, /not yet reported the policy as in force/);
  assert.equal(normalizeCarrierStatus('SML', { statusRaw: 'IN FORCE' }).status, 'PAID_IN_FORCE');
});

test('pending underwriting with open carrier requirements becomes Additional Requirements Needed', () => {
  const r = normalizeCarrierStatus('SML', { statusRaw: 'PENDING - UNDERWRITING', requirements: [{ code: 'APS', status: 'outstanding' }] });
  assert.equal(r.status, 'REQUIREMENTS_NEEDED');
  const done = normalizeCarrierStatus('SML', { statusRaw: 'PENDING - UNDERWRITING', requirements: [{ code: 'APS', status: 'received' }] });
  assert.equal(done.status, 'PENDING_UW');
});

test('unknown carrier wording is flagged for review, never guessed', () => {
  const r = normalizeCarrierStatus('SML', { statusRaw: 'SOMETHING NEW' });
  assert.equal(r.status, 'UNMAPPED');
  assert.equal(r.needsReview, true);
});

test('declines and postponements keep their decision type', () => {
  assert.equal(normalizeCarrierStatus('SML', { statusRaw: 'POSTPONED' }).decisionType, 'postponed');
  assert.equal(normalizeCarrierStatus('SML', { statusRaw: 'DECLINED' }).decisionType, 'declined');
});

test('CRM stage mapping round-trips', () => {
  for (const s of ['PENDING_UW', 'ISSUED_NOT_PAID', 'PAID_IN_FORCE', 'DECLINED']) {
    const stage = crmStageFor(s);
    assert.ok(stage, `no CRM stage for ${s}`);
    assert.equal(normalizeCrmStatus(stage), s);
  }
});

test('field encryption round-trips and is randomized', () => {
  const a = C.encrypt('555-0100'), b = C.encrypt('555-0100');
  assert.notEqual(a, b);
  assert.equal(C.decrypt(a), '555-0100');
  assert.equal(C.decryptBuffer(C.encryptBuffer(Buffer.from('doc'))).toString(), 'doc');
});

test('blind index normalizes phone formatting and email case', () => {
  assert.equal(C.blindIndex('phone', '(555) 010-0199'), C.blindIndex('phone', '+1 555.010.0199'));
  assert.equal(C.blindIndex('email', 'Pat@Example.com '), C.blindIndex('email', 'pat@example.com'));
});

test('passwords hash with salt and verify', () => {
  const h = C.hashPassword('Correct-Horse-9!');
  assert.ok(C.verifyPassword('Correct-Horse-9!', h));
  assert.ok(!C.verifyPassword('wrong', h));
  assert.ok(C.passwordPolicyError('short'));
});

test('TOTP matches RFC 6238 behaviour', () => {
  const s = C.newTotpSecret();
  const code = C.totp(s);
  assert.match(code, /^\d{6}$/);
  assert.ok(C.verifyTotp(s, code));
  assert.ok(!C.verifyTotp(s, code === '000000' ? '111111' : '000000'));
});

test('carrier email wording: negations, several forward steps, adverse outcomes', async () => {
  const { openDb } = await import('../server/db/index.js'); openDb();
  const { readEmail, decide } = await import('../server/email/reader.js');
  const pend = { std_status: 'PENDING_UW', premium_status: null };
  const d = (text) => decide(readEmail({ from: '', subject: '', text }), pend);
  assert.equal(d('The application has been approved as applied.').stdStatus, 'APPROVED');
  assert.ok(d('The application has not been approved yet.').none, 'a negation is not an approval');
  assert.equal(d('Your application was approved. The policy has been issued and mailed.').stdStatus, 'ISSUED', 'approved and issued = issued');
  const decl = d('After review we are unable to offer coverage on this application.');
  assert.equal(decl.stdStatus, 'DECLINED'); assert.match(decl.review, /Adverse/);
  assert.ok(d('The case is under review. We have closed the application as incomplete.').review, 'a withdrawal is held for a person');
  const req = d('We need the signed HIPAA authorization form before underwriting can continue.');
  assert.equal(req.stdStatus, 'REQUIREMENTS_NEEDED'); assert.match(req.actionRequired, /HIPAA/);
  const back = decide(readEmail({ from: '', subject: '', text: 'We have received your application.' }), { std_status: 'APPROVED' });
  assert.match(back.review, /earlier stage/);
  const pay = decide(readEmail({ from: '', subject: '', text: 'The bank draft was returned for insufficient funds.' }), { std_status: 'PAID_IN_FORCE', premium_status: 'current' });
  assert.equal(pay.premiumStatus, 'past_due'); assert.ok(!pay.review);
});

test('carrier report statuses translate to standard statuses, unknown ones are left for a person', async () => {
  const { guessStatus } = await import('../server/reports/reportImport.js');
  const g = (s) => guessStatus(s)?.std ?? null;
  assert.equal(g('Inforce'), 'PAID_IN_FORCE');
  assert.equal(g('Issued - Pending Delivery'), 'ISSUED_NOT_PAID');
  assert.equal(g('Issued'), 'ISSUED');
  assert.equal(g('Approved - Pending Issue'), 'APPROVED');
  assert.equal(g('Pending - Requirements Outstanding'), 'REQUIREMENTS_NEEDED');
  assert.equal(g('Underwriting Review'), 'PENDING_UW');
  assert.equal(g('Not Taken'), 'NOT_TAKEN');
  assert.equal(g('Lapsed'), 'CANCELED'); assert.equal(guessStatus('Lapsed').premiumStatus, 'lapsed');
  assert.equal(g('Suspended - Home Office Hold'), null);
});

test('daily to-do list counts work waiting and runs once a day', async () => {
  const { run } = await import('../server/db/index.js');
  const { dailyDigest } = await import('../server/scheduler.js');
  run(`INSERT INTO carrier_emails(message_key,received_at,intake,body_enc,detected_json,outcome) VALUES('k1',datetime('now'),'paste','x','{}','needs_review')`);
  const r = dailyDigest({ force: true });
  assert.equal(r.emails, 1);
  assert.equal(dailyDigest(), null, 'already sent today');
});
