// Live (non-demo) first run. Loads the agency's carriers and default settings, and creates
// the owner account from OWNER_EMAIL with a one-time setup link printed to the server log.
// No sample data and no passwords are created.
import { all, get, run, setSetting, DEFAULT_SETTINGS } from '../db/index.js';
import { CARRIERS } from '../sandbox/generate.js';
import { bootstrapFirstOwner, pendingOwnerSetupLink } from '../auth/access.js';

export function firstRun() {
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) if (!get('SELECT 1 x FROM settings WHERE key = ?', [k])) setSetting(k, v);
  if (!get('SELECT 1 x FROM settings WHERE key = ?', ['crm_name'])) setSetting('crm_name', 'PolicyTek');
  if (!get('SELECT 1 x FROM carriers LIMIT 1')) {
    for (const c of CARRIERS) {
      run(`INSERT INTO carriers(id,code,name,integration_type,adapter,enabled,access_status,access_notes,poll_minutes,supports_webhooks,auto_update_crm,credential_ref,settings_json)
           VALUES(?,?,?,?,?,1,'approved',?,0,0,0,NULL,?)`, [c.id, c.code, c.name, c.type, c.adapter, c.notes, JSON.stringify({ contractedVia: 'Family First Life (IMO)' })]);
    }
    console.log(`[setup] loaded ${all('SELECT id FROM carriers').length} carriers`);
  }
  const email = process.env.OWNER_EMAIL;
  if (!get('SELECT 1 x FROM users LIMIT 1')) {
    if (!email) { console.log('[setup] No users yet. Set OWNER_EMAIL (and optionally OWNER_NAME), then restart, to create the owner account.'); return; }
    const out = bootstrapFirstOwner({ email, name: process.env.OWNER_NAME });
    if (out.error) { console.log(`[setup] ${out.error}`); return; }
    printLink(out);
    return;
  }
  const again = pendingOwnerSetupLink();
  if (again) printLink(again);
}

function printLink({ link, expiresAt }) {
  console.log('[setup] ============================================================');
  console.log('[setup] Owner account ready. Open this one-time link to set your password');
  console.log(`[setup] (works once, expires ${expiresAt}):`);
  console.log(`[setup] ${link}`);
  console.log('[setup] ============================================================');
}
