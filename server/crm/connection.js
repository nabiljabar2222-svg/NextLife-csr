// PolicyTek (CRM) connection settings: the API address, how the key is sent, and a
// connection test. The key itself lives only in the encrypted vault as crm.api_token.
//
// Modes:
//   sandbox            demo stand-in with made-up records
//   not_connected      live install, nothing entered yet
//   connected_unmapped address + key saved; record sync and CRM writes stay OFF until
//                      the field mapping is built from PolicyTek's API documentation
//   live               mapping built and verified; sync and confirmed writes run
import net from 'node:net';
import { config } from '../config.js';
import { getSetting, setSetting, nowIso } from '../db/index.js';
import { getSecret, putSecret } from '../security/vault.js';
import { audit } from '../audit/audit.js';

export const CRM_MODES = ['sandbox', 'not_connected', 'connected_unmapped', 'live'];
const HEADER = /^[A-Za-z0-9-]{1,40}$/;
const PREFIX = /^[A-Za-z0-9-]{0,20}$/;

export function crmMode() {
  const m = getSetting('crm_mode');
  if (CRM_MODES.includes(m)) return m;
  return config.demoMode ? 'sandbox' : 'not_connected';
}
/** Record sync and CRM writes only run against the sandbox or a verified mapping. */
export const crmSyncAllowed = () => ['sandbox', 'live'].includes(crmMode());

export function crmAuth() {
  return { header: getSetting('crm_auth_header') || 'Authorization', prefix: getSetting('crm_auth_prefix') ?? 'Bearer' };
}

export function connectionInfo() {
  const lastTest = getSetting('crm_last_test');
  return {
    mode: crmMode(), baseUrl: getSetting('crm_base_url') || '', ...crmAuth(), hasKey: !!getSecret('crm.api_token'),
    lastTest: lastTest ? JSON.parse(lastTest) : null, editable: !config.demoMode,
  };
}

function privateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  if (net.isIP(h) === 4) return /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
  if (net.isIP(h) === 6) return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80');
  return false;
}
const allowPrivate = () => process.env.CRM_ALLOW_PRIVATE_HOSTS === 'true'; // tests only

export function validateBaseUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return { error: 'Enter the full API address, starting with https://' }; }
  if (u.protocol !== 'https:' && !(allowPrivate() && u.protocol === 'http:')) return { error: 'The API address must start with https://' };
  if (u.username || u.password) return { error: 'Put the key in the key field, not in the address.' };
  if (privateHost(u.hostname) && !allowPrivate()) return { error: 'That address points inside a private network. Use the public API address from PolicyTek.' };
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return { url: u.toString() };
}

/** Owner/admin saves the address and (optionally) a new key. Never echoes or logs the key. */
export function saveConnection({ baseUrl, apiKey, authHeader, authPrefix }, actor) {
  if (config.demoMode) return { status: 403, error: 'Connecting the real PolicyTek is turned off on the demo, because anyone with the demo link can sign in. Connect it on your live setup.' };
  const v = validateBaseUrl(baseUrl);
  if (v.error) return { status: 400, error: v.error };
  const header = (authHeader ?? '').trim() || 'Authorization';
  const prefix = (authPrefix ?? 'Bearer').trim();
  if (!HEADER.test(header)) return { status: 400, error: 'The key header name may use only letters, digits and hyphens.' };
  if (!PREFIX.test(prefix)) return { status: 400, error: 'The prefix may use only letters, digits and hyphens (or leave it empty).' };
  const key = apiKey == null ? '' : String(apiKey).trim();
  if (!key && !getSecret('crm.api_token')) return { status: 400, error: 'Enter the API key.' };
  if (key && (key.length < 8 || key.length > 4096 || /\s/.test(key))) return { status: 400, error: 'That does not look like an API key (no spaces; 8 to 4096 characters).' };

  const before = connectionInfo();
  setSetting('crm_base_url', v.url);
  setSetting('crm_auth_header', header);
  setSetting('crm_auth_prefix', prefix);
  setSetting('crm_name', 'PolicyTek');
  if (key) putSecret('crm.api_token', key, actor.email);
  // Any change of address or key needs the mapping verified again before sync or writes.
  if (before.mode !== 'connected_unmapped') setSetting('crm_mode', 'connected_unmapped');
  setSetting('crm_last_test', '');
  audit({ user: actor, action: 'crm.connection_update', resourceType: 'integration', resourceId: 'crm',
    details: { baseUrl: v.url, authHeader: header, authPrefix: prefix, keyChanged: !!key, modeBefore: before.mode, modeAfter: 'connected_unmapped' } });
  return { ok: true, connection: connectionInfo() };
}

/**
 * Reachability + key check: one GET to the API address with the key. It reports what the
 * server answered; it does not claim any records were read or synced.
 */
export async function testConnection(actor) {
  const mode = crmMode();
  const baseUrl = getSetting('crm_base_url');
  const key = getSecret('crm.api_token');
  let result;
  if (!baseUrl || !key) result = { ok: false, kind: 'not_set', message: 'Enter the API address and key first.' };
  else {
    const target = mode === 'sandbox' ? new URL('meta', baseUrl) : new URL(baseUrl);
    if (mode !== 'sandbox' && validateBaseUrl(baseUrl).error) result = { ok: false, kind: 'bad_address', message: validateBaseUrl(baseUrl).error };
    else {
      const { header, prefix } = crmAuth();
      const t0 = Date.now();
      try {
        const res = await fetch(target, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15_000),
          headers: { [header]: prefix ? `${prefix} ${key}` : key, Accept: 'application/json' } });
        const ms = Date.now() - t0;
        const s = res.status;
        if (s >= 200 && s < 300) result = { ok: true, kind: 'ok', status: s, ms, message: 'PolicyTek answered and accepted the key.' };
        else if (s === 401 || s === 403) result = { ok: false, kind: 'key_rejected', status: s, ms, message: 'PolicyTek answered but did not accept the key (or the way it is sent). Check the key, and the header name and prefix in PolicyTek\'s API documentation.' };
        else if (s === 404 || s === 405) result = { ok: false, kind: 'path', status: s, ms, message: 'The server answered, but there is nothing at this exact address. Check the API address in PolicyTek\'s API documentation.' };
        else if (s >= 300 && s < 400) result = { ok: false, kind: 'redirect', status: s, ms, message: 'The address redirects elsewhere. Use the exact API address from PolicyTek\'s documentation.' };
        else if (s === 429) result = { ok: false, kind: 'rate_limited', status: s, ms, message: 'PolicyTek asked us to slow down (rate limit). Try again in a minute.' };
        else result = { ok: false, kind: 'server_error', status: s, ms, message: `PolicyTek answered with an error (${s}). Try again later.` };
      } catch (e) {
        result = { ok: false, kind: 'unreachable', message: e.name === 'TimeoutError' ? 'No answer within 15 seconds. Check the address.' : 'Could not reach that address. Check it is typed correctly.' };
      }
    }
  }
  result.at = nowIso();
  result.mode = mode;
  setSetting('crm_last_test', JSON.stringify(result));
  audit({ user: actor, action: 'crm.connection_test', resourceType: 'integration', resourceId: 'crm', outcome: result.ok ? 'success' : 'failure',
    details: { kind: result.kind, status: result.status ?? null } });
  return result;
}
