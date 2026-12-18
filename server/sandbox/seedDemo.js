// Creates the demo agency: users/roles, agents, the agency's carriers, encrypted
// credentials and settings. Policy data arrives through the real sync path afterwards.
import fs from 'node:fs';
import path from 'node:path';
import { run, tx, get, DEFAULT_SETTINGS, setSetting } from '../db/index.js';
import { hashPassword, encrypt, newTotpSecret } from '../security/crypto.js';
import { putSecret } from '../security/vault.js';
import { config, DATA_DIR } from '../config.js';
import { generate, writeSandbox, AGENTS, CARRIERS } from './generate.js';
import { audit } from '../audit/audit.js';

export const DEMO_PASSWORD = 'DemoAgency!2026';
export const DEMO_USERS = [
  { id: 'USR-OWN', email: 'owner@demo-agency.test', name: 'Avery Morgan', role: 'owner' },
  { id: 'USR-ADM', email: 'admin@demo-agency.test', name: 'Priya Patel', role: 'admin' },
  { id: 'USR-MGR', email: 'laura@demo-agency.test', name: 'Laura Bennett', role: 'sales_manager' },
  { id: 'USR-CSR', email: 'csr@demo-agency.test', name: 'Carlos Diaz', role: 'csr' },
  ...AGENTS.map((a, i) => ({ id: `USR-A0${i + 1}`, email: a.email, name: a.name, role: 'agent', agentId: a.id })),
];

export function isSeeded() { return !!get('SELECT 1 AS x FROM users LIMIT 1'); }

export function seedDemo() {
  const g = generate();
  const creds = writeSandbox(g);
  const pw = hashPassword(DEMO_PASSWORD);
  tx(() => {
    for (const a of AGENTS) run('INSERT INTO agents(id,name,npn,email,manager_user_id) VALUES(?,?,?,?,?)', [a.id, a.name, a.npn, a.email, a.manager]);
    for (const u of DEMO_USERS) {
      run('INSERT INTO users(id,email,name,role,agent_id,password_hash,mfa_secret_enc,mfa_enabled) VALUES(?,?,?,?,?,?,?,1)',
        [u.id, u.email, u.name, u.role, u.agentId || null, pw, encrypt(newTotpSecret())]);
    }
    for (const c of CARRIERS) {
      const settings = { contractedVia: 'Family First Life (IMO)' };
      run(`INSERT INTO carriers(id,code,name,integration_type,adapter,enabled,access_status,access_notes,poll_minutes,supports_webhooks,auto_update_crm,credential_ref,settings_json)
           VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?)`, [c.id, c.code, c.name, c.type, c.adapter, c.access === 'approved' ? 1 : 0, c.access, c.notes, c.poll, c.webhooks, c.cred, JSON.stringify(settings)]);
      for (const [agentId, num] of Object.entries(g.writing[c.code])) run('INSERT INTO agent_carrier_numbers(agent_id,carrier_id,writing_number) VALUES(?,?,?)', [agentId, c.id, num]);
    }
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) setSetting(k, v);
    setSetting('crm_base_url', `${config.internalUrl}/sandbox/crm/api/v1/`);
    setSetting('crm_record_url_template', '/sandbox/crm/records/{id}');
    setSetting('crm_name', 'PolicyTek');
    setSetting('crm_mode', 'sandbox');
    // A newly contracted agent (no business yet, no login) and two people asking for access.
    run('INSERT INTO agents(id,name,npn,email,manager_user_id) VALUES(?,?,?,?,?)', ['AGT-007', 'Tom Becker', '20455618', 'tom@demo-agency.test', 'USR-MGR']);
    run(`INSERT INTO access_requests(name,email,requested_role,message,ip,created_at) VALUES(?,?,?,?,?,datetime('now','-3 hours'))`,
      ['Tom Becker', 'tom@demo-agency.test', 'agent', 'New agent on Laura\'s team — just got contracted through FFL. Need to see my cases.', '127.0.0.1']);
    run(`INSERT INTO access_requests(name,email,requested_role,message,ip,created_at) VALUES(?,?,?,?,?,datetime('now','-50 minutes'))`,
      ['Nina Alvarez', 'nina@demo-agency.test', 'csr', 'Starting Monday as a part-time CSR to help with portal check-ins.', '127.0.0.1']);
  });
  putSecret('crm.api_token', creds.crmToken, 'seed');
  audit({ actor: 'system:seed', action: 'demo.seed', details: { policies: g.policies.length } });
  return { policies: g.policies.length };
}

export const readPortalEntries = () => JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'sandbox', 'portal-entries.json'), 'utf8'));
