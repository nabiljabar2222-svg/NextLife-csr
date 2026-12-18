// Audit logging service. Every row carries a SHA-256 hash of its content plus
// the previous row's hash, so any edit or deletion breaks the chain.
import crypto from 'node:crypto';
import { get, run, all, nowIso } from '../db/index.js';

let lastHash = null;

export function audit({ user = null, actor, action, resourceType = null, resourceId = null, outcome = 'success', details = null, ip = null }) {
  if (lastHash === null) lastHash = get('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1')?.hash || 'GENESIS';
  const row = {
    ts: nowIso(),
    user_id: user?.id || null,
    actor: actor || user?.email || 'system',
    action,
    resource_type: resourceType,
    resource_id: resourceId == null ? null : String(resourceId),
    outcome,
    details: details == null ? null : JSON.stringify(details),
    ip,
    prev_hash: lastHash,
  };
  row.hash = crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex');
  run(`INSERT INTO audit_log (ts,user_id,actor,action,resource_type,resource_id,outcome,details,ip,prev_hash,hash)
       VALUES (@ts,@user_id,@actor,@action,@resource_type,@resource_id,@outcome,@details,@ip,@prev_hash,@hash)`, row);
  lastHash = row.hash;
  return row;
}

/** Re-computes the hash chain. Returns { ok, checked, brokenAt }. */
export function verifyAuditChain() {
  const rows = all('SELECT * FROM audit_log ORDER BY id ASC');
  let prev = null;
  for (const r of rows) {
    const { id, hash, ...rest } = r;
    // The first surviving row may follow rows removed by retention; accept its stored prev_hash.
    if (prev !== null && rest.prev_hash !== prev) return { ok: false, checked: rows.length, brokenAt: id };
    const calc = crypto.createHash('sha256').update(JSON.stringify({
      ts: rest.ts, user_id: rest.user_id, actor: rest.actor, action: rest.action, resource_type: rest.resource_type,
      resource_id: rest.resource_id, outcome: rest.outcome, details: rest.details, ip: rest.ip, prev_hash: rest.prev_hash,
    })).digest('hex');
    if (calc !== hash) return { ok: false, checked: rows.length, brokenAt: id };
    prev = hash;
  }
  return { ok: true, checked: rows.length, brokenAt: null };
}

export function resetAuditCache() { lastHash = null; }
