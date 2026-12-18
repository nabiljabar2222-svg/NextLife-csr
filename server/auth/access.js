// Access requests and invitations. Anyone may ask for an account; nothing is granted
// until an owner or administrator approves it, picks the role and (for producers) the
// agent record. Approval creates the user with an unusable password and a one-time,
// 72-hour link to set one. Only token hashes are stored. MFA enrollment follows at first sign-in.
import crypto from 'node:crypto';
import { all, get, run, tx } from '../db/index.js';
import { config } from '../config.js';
import { hashPassword, passwordPolicyError, encrypt, newTotpSecret, randomToken, hashToken } from '../security/crypto.js';
import { ROLES } from './rbac.js';
import { audit } from '../audit/audit.js';
import { emit } from '../notifications/notificationService.js';

const REQUESTABLE = ['agent', 'csr', 'sales_manager', 'admin'];
const INVITE_HOURS = 72;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

/** Public. The answer never says whether the email already has an account or a request. */
export function submitAccessRequest({ name, email, role, message }, ip) {
  name = clip(name, 100); email = clip(email, 254).toLowerCase(); message = clip(message, 1000);
  if (!name) return { error: 'Enter your name.' };
  if (!EMAIL.test(email)) return { error: 'Enter a valid email address.' };
  if (!REQUESTABLE.includes(role)) return { error: 'Choose the kind of access you need.' };
  const exists = get('SELECT 1 x FROM users WHERE lower(email) = ?', [email]) || get(`SELECT 1 x FROM access_requests WHERE lower(email) = ? AND status = 'pending'`, [email]);
  if (!exists) {
    const id = run('INSERT INTO access_requests(name,email,requested_role,message,ip) VALUES(?,?,?,?,?)', [name, email, role, message || null, ip]).lastInsertRowid;
    audit({ actor: `public:${email}`, action: 'access.request', resourceType: 'access_request', resourceId: String(id), ip, details: { role } });
    emit('access_request', { title: `${name} is requesting ${ROLES[role].label} access`, body: 'Review it under Administration › Access requests.', dedupeKey: `req:${id}`, roles: ['owner', 'admin'], link: '#/admin?tab=access' });
  } else {
    audit({ actor: `public:${email}`, action: 'access.request', outcome: 'denied', ip, details: { reason: 'duplicate_or_existing' } });
  }
  return { ok: true };
}

export const listAccessRequests = () => all(`SELECT r.*, u.name AS decided_by_name FROM access_requests r LEFT JOIN users u ON u.id = r.decided_by
  ORDER BY r.status = 'pending' DESC, r.created_at DESC LIMIT 200`);
export const pendingRequestCount = () => get(`SELECT COUNT(*) n FROM access_requests WHERE status = 'pending'`).n;

function newInvite(userId, byUserId) {
  const token = randomToken();
  const expires = new Date(Date.now() + INVITE_HOURS * 3_600_000).toISOString();
  run('UPDATE user_invites SET used_at = ? WHERE user_id = ? AND used_at IS NULL', [new Date().toISOString(), userId]); // older links stop working
  run('INSERT INTO user_invites(token_hash,user_id,created_by,expires_at) VALUES(?,?,?,?)', [hashToken(token), userId, byUserId, expires]);
  return { link: `${config.publicUrl}/#/setup?token=${token}`, expiresAt: expires };
}

function queueInviteEmail(email, link, name) {
  run('INSERT INTO outbox(channel,to_addr,subject,body) VALUES(?,?,?,?)', ['email', email, '[Agency AI CSR] Your access was approved',
    `Hi ${name},\n\nYour access to the agency's AI CSR was approved. Set your password here (the link works once and expires in ${INVITE_HOURS} hours):\n\n${link}\n\nYou will then set up an authenticator app for two-step sign-in.\n\nIf you did not ask for access, ignore this message.`]);
}

export function approveAccessRequest(id, { role, agentId, note }, actor) {
  const r = get('SELECT * FROM access_requests WHERE id = ?', [id]);
  if (!r) return { status: 404, error: 'Request not found' };
  if (r.status !== 'pending') return { status: 409, error: `This request was already ${r.status}.` };
  if (!REQUESTABLE.includes(role)) return { status: 400, error: 'Choose a role (owner accounts cannot be granted from a request).' };
  if (role === 'admin' && actor.role !== 'owner') return { status: 403, error: 'Only the agency owner can grant Administrator access.' };
  if (role === 'agent' && !agentId) return { status: 400, error: 'Link the agent to their agent record so they see only their own book.' };
  if (agentId && !get('SELECT 1 x FROM agents WHERE id = ?', [agentId])) return { status: 400, error: 'Unknown agent record' };
  if (agentId && get('SELECT 1 x FROM users WHERE agent_id = ? AND active = 1', [agentId])) return { status: 409, error: 'That agent record already has an active login.' };
  if (get('SELECT 1 x FROM users WHERE lower(email) = lower(?)', [r.email])) return { status: 409, error: 'A user with this email already exists.' };
  const userId = `USR-${Date.now().toString(36).toUpperCase()}${crypto.randomInt(36 ** 3).toString(36).toUpperCase()}`;
  const invite = tx(() => {
    // Unusable password until they set their own through the one-time link.
    run('INSERT INTO users(id,email,name,role,agent_id,password_hash,mfa_secret_enc,mfa_enabled) VALUES(?,?,?,?,?,?,?,0)',
      [userId, r.email, r.name, role, ['agent', 'sales_manager'].includes(role) ? agentId || null : null, hashPassword(randomToken()), encrypt(newTotpSecret())]);
    run(`UPDATE access_requests SET status='approved', decided_by=?, decided_at=datetime('now'), decision_note=?, granted_role=?, user_id=? WHERE id=?`,
      [actor.id, clip(note, 500) || null, role, userId, id]);
    return newInvite(userId, actor.id);
  });
  queueInviteEmail(r.email, invite.link, r.name);
  audit({ user: actor, action: 'access.approve', resourceType: 'access_request', resourceId: String(id), details: { email: r.email, requested: r.requested_role, granted: role, agentId: agentId || null, userId } });
  return { ok: true, userId, inviteLink: invite.link, expiresAt: invite.expiresAt };
}

export function denyAccessRequest(id, { note }, actor) {
  const r = get('SELECT * FROM access_requests WHERE id = ?', [id]);
  if (!r) return { status: 404, error: 'Request not found' };
  if (r.status !== 'pending') return { status: 409, error: `This request was already ${r.status}.` };
  run(`UPDATE access_requests SET status='denied', decided_by=?, decided_at=datetime('now'), decision_note=? WHERE id=?`, [actor.id, clip(note, 500) || null, id]);
  audit({ user: actor, action: 'access.deny', resourceType: 'access_request', resourceId: String(id), details: { email: r.email } });
  return { ok: true };
}

/** A fresh link for a user who has not set a password yet (or lost the first link). */
export function reissueInvite(userId, actor) {
  const u = get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!u) return { status: 404, error: 'User not found' };
  if (u.role === 'owner' && actor.role !== 'owner') return { status: 403, error: 'Only an owner can do this for an owner account' };
  const invite = newInvite(u.id, actor.id);
  queueInviteEmail(u.email, invite.link, u.name);
  audit({ user: actor, action: 'access.invite_link', resourceType: 'user', resourceId: u.id });
  return { ok: true, inviteLink: invite.link, expiresAt: invite.expiresAt };
}

function validInvite(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const inv = get('SELECT * FROM user_invites WHERE token_hash = ?', [hashToken(token)]);
  if (!inv || inv.used_at || new Date(inv.expires_at) < new Date()) return null;
  const u = get('SELECT id, name, email, role, active FROM users WHERE id = ?', [inv.user_id]);
  return u?.active ? { inv, u } : null;
}
export function describeInvite(token) {
  const v = validInvite(token);
  return v ? { name: v.u.name, email: v.u.email, role: ROLES[v.u.role].label } : null;
}
export function completeInvite(token, password, ip) {
  const v = validInvite(token);
  if (!v) return { status: 400, error: 'This link is invalid, expired or already used. Ask an administrator for a new one.' };
  const pe = passwordPolicyError(password); if (pe) return { status: 400, error: pe };
  tx(() => {
    run('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?', [hashPassword(password), v.u.id]);
    run('UPDATE user_invites SET used_at = ? WHERE token_hash = ?', [new Date().toISOString(), v.inv.token_hash]);
  });
  audit({ actor: v.u.email, action: 'access.password_set', resourceType: 'user', resourceId: v.u.id, ip });
  return { ok: true, email: v.u.email };
}

/**
 * Live (non-demo) first run: creates the agency owner when no user exists yet, with an
 * unusable password and a one-time setup link. Does nothing once any user exists.
 */
export function bootstrapFirstOwner({ email, name }) {
  if (get('SELECT 1 x FROM users LIMIT 1')) return { skipped: 'users_exist' };
  email = clip(email, 254).toLowerCase(); name = clip(name, 100) || 'Agency Owner';
  if (!EMAIL.test(email)) return { error: 'OWNER_EMAIL is not a valid email address' };
  const userId = 'USR-OWNER';
  const invite = tx(() => {
    run('INSERT INTO users(id,email,name,role,agent_id,password_hash,mfa_secret_enc,mfa_enabled) VALUES(?,?,?,?,?,?,?,0)',
      [userId, email, name, 'owner', null, hashPassword(randomToken()), encrypt(newTotpSecret())]);
    return newInvite(userId, null);
  });
  audit({ actor: 'system:first-run', action: 'access.bootstrap_owner', resourceType: 'user', resourceId: userId, details: { email } });
  return { ok: true, link: invite.link, expiresAt: invite.expiresAt };
}

/** Live restart before the owner ever signed in: a fresh one-time link (the old one stops working). */
export function pendingOwnerSetupLink() {
  const o = get(`SELECT id FROM users WHERE role = 'owner' AND last_login_at IS NULL ORDER BY created_at LIMIT 1`);
  if (!o || get(`SELECT 1 x FROM users WHERE last_login_at IS NOT NULL LIMIT 1`)) return null;
  const invite = newInvite(o.id, null);
  audit({ actor: 'system:first-run', action: 'access.invite_link', resourceType: 'user', resourceId: o.id });
  return invite;
}
