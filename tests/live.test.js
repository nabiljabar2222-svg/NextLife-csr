// Live (non-demo) setup: first-run owner link, carriers, and the PolicyTek connection
// (save, test against a stand-in API, key never echoed, record sync held until mapped).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { totp } from '../server/security/crypto.js';

const PORT = 4000 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'pt_live_test_key_9f3a1c';
let server, fakeCrm, fakeUrl, setupLink;
const seenHeaders = [];

before(async () => {
  // Stand-in for PolicyTek's API: accepts only X-Api-Key with the right key.
  fakeCrm = http.createServer((req, res) => {
    seenHeaders.push(req.headers['x-api-key'] || req.headers.authorization || null);
    res.writeHead(req.headers['x-api-key'] === KEY ? 200 : 401, { 'Content-Type': 'application/json' }).end('{}');
  });
  await new Promise((r) => fakeCrm.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${fakeCrm.address().port}/api/v1/`;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csr-live-'));
  server = spawn(process.execPath, ['--no-warnings', 'server/index.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, NODE_ENV: 'production', DEMO_MODE: 'false', SECURE_COOKIES: 'true',
      APP_MASTER_KEY: crypto.randomBytes(32).toString('base64'), PUBLIC_URL: BASE, OWNER_EMAIL: 'owner@agency.test', OWNER_NAME: 'Agency Owner',
      SCHEDULER_ENABLED: 'false', LOGIN_RATE_LIMIT: '500', CRM_ALLOW_PRIVATE_HOSTS: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not print a setup link')), 20000);
    let out = '';
    server.stdout.on('data', (d) => { out += d; const m = out.match(/\[setup\] (http\S+#\/setup\?token=\S+)/); if (m) { setupLink = m[1]; clearTimeout(t); resolve(); } });
    server.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
});
after(() => { server?.kill(); fakeCrm?.close(); });

let cookie = '';
async function call(method, p, body) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'agency-csr', cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, body: json, text };
}

test('live first run: owner sets a password from the one-time link, then must enroll MFA', async () => {
  assert.ok(setupLink.startsWith(`${BASE}/#/setup?token=`));
  const token = new URL(setupLink.replace('#/setup', 'setup')).searchParams.get('token');
  assert.equal((await call('POST', '/api/auth/login', { email: 'owner@agency.test', password: 'Anything!12345' })).status, 401, 'no usable password before setup');
  assert.equal((await call('GET', '/api/auth/demo-mfa')).status, 404, 'no demo helpers on a live setup');
  assert.equal((await call('POST', '/api/auth/setup', { token, password: 'OwnerPass!2026xyz' })).status, 200);
  assert.equal((await call('POST', '/api/auth/setup', { token, password: 'OwnerPass!2026xyz' })).status, 400, 'link works once');
  const l = await call('POST', '/api/auth/login', { email: 'owner@agency.test', password: 'OwnerPass!2026xyz' });
  assert.equal(l.status, 200);
  assert.ok(l.body.mfaEnrollment?.secret, 'first sign-in enrolls an authenticator');
  assert.equal((await call('POST', '/api/auth/mfa', { code: totp(l.body.mfaEnrollment.secret) })).status, 200);
  const me = await call('GET', '/api/auth/me');
  assert.equal(me.body.user.role, 'owner');
});

test('live first run loads the eight contracted carriers and no sample data', async () => {
  const d = (await call('GET', '/api/integrations')).body;
  assert.deepEqual(d.carriers.map((c) => c.code).sort(), ['AET', 'AFL', 'AMR', 'CBG', 'ETH', 'FID', 'MOO', 'TRA']);
  assert.equal(d.crm.connection.mode, 'not_connected');
  assert.equal((await call('GET', '/api/policies')).body.total ?? (await call('GET', '/api/policies')).body.rows?.length ?? 0, 0);
});

test('PolicyTek connection: save, test, key never echoed, records held until mapped', async () => {
  assert.equal((await call('PUT', '/api/integrations/crm/connection', { baseUrl: 'ftp://x', apiKey: KEY })).status, 400);
  // Wrong way of sending the key: PolicyTek stand-in rejects it, and the test says so.
  assert.equal((await call('PUT', '/api/integrations/crm/connection', { baseUrl: fakeUrl, apiKey: KEY })).status, 200);
  let t = (await call('POST', '/api/integrations/crm/test')).body;
  assert.equal(t.ok, false); assert.equal(t.kind, 'key_rejected');
  assert.equal(seenHeaders.at(-1), `Bearer ${KEY}`);
  // Header changed to what the docs say; key left blank keeps the saved one.
  assert.equal((await call('PUT', '/api/integrations/crm/connection', { baseUrl: fakeUrl, apiKey: null, authHeader: 'X-Api-Key', authPrefix: '' })).status, 200);
  t = (await call('POST', '/api/integrations/crm/test')).body;
  assert.equal(t.ok, true, t.message);
  const conn = await call('GET', '/api/integrations/crm/connection');
  assert.equal(conn.body.mode, 'connected_unmapped'); assert.equal(conn.body.hasKey, true);
  for (const p of ['/api/integrations/crm/connection', '/api/integrations', '/api/admin/audit?limit=2000']) {
    assert.ok(!(await call('GET', p)).text.includes(KEY), `key must not appear in ${p}`);
  }
  const sync = await call('POST', '/api/integrations/crm/sync', {});
  assert.equal(sync.status, 400);
  assert.match(sync.body.error, /record mapping/);
});

test('tracking mailbox: saved without echoing the password; an unreachable server is reported, not hidden', async () => {
  const PW = 'abcd efgh ijkl mnop';
  assert.equal((await call('PUT', '/api/integrations/mailbox', { host: 'localhost', user: 'x@agency.test', password: PW })).status, 400);
  assert.equal((await call('PUT', '/api/integrations/mailbox', { host: 'imap.invalid', port: 993, user: 'carrier-updates@agency.test', password: PW, everyMinutes: 10 })).status, 200);
  const info = await call('GET', '/api/integrations/mailbox');
  assert.equal(info.body.hasPassword, true);
  assert.ok(!info.text.includes('efgh'), 'password never returned');
  assert.equal(info.body.domains.length, 8);
  const chk = (await call('POST', '/api/integrations/mailbox/check')).body;
  assert.equal(chk.ok, false);
  assert.match(chk.message, /Could not check the mailbox|refused the sign-in/);
  assert.ok(!(await call('GET', '/api/admin/audit?limit=2000')).text.includes('efgh'));
});
