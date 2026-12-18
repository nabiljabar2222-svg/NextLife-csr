// Authentication & session management: password + TOTP MFA, server-side
// sessions with idle and absolute expiry, account lockout, access logging.
import { get, run, all, nowIso } from '../db/index.js';
import { config } from '../config.js';
import { verifyPassword, verifyTotp, randomToken, hashToken, decrypt, encrypt, newTotpSecret, otpauthUrl } from '../security/crypto.js';
import { audit } from '../audit/audit.js';
import { can } from './rbac.js';

const COOKIE = 'csr_sid';
const minutes = (n) => n * 60_000;

export function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((c) => c.trim().split('=')).filter(([k]) => k).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
function setCookie(res, token, maxAgeMs) {
  const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
  if (config.security.secureCookies) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function login({ email, password, ip, userAgent }, res) {
  const user = get('SELECT * FROM users WHERE lower(email) = lower(?)', [String(email || '')]);
  const fail = (reason) => {
    audit({ actor: email || 'unknown', user, action: 'auth.login', outcome: 'denied', details: { reason }, ip });
    return { ok: false, error: 'Invalid email or password.' };
  };
  if (!user || !user.active) return fail('unknown_or_inactive');
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    audit({ user, action: 'auth.login', outcome: 'denied', details: { reason: 'locked' }, ip });
    return { ok: false, error: 'Account temporarily locked after repeated failures. Try later or contact an administrator.' };
  }
  if (!verifyPassword(String(password || ''), user.password_hash)) {
    const failed = user.failed_logins + 1;
    const lock = failed >= config.security.maxFailedLogins ? new Date(Date.now() + minutes(config.security.lockoutMinutes)).toISOString() : null;
    run('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', [lock ? 0 : failed, lock, user.id]);
    return fail(lock ? 'locked_now' : 'bad_password');
  }
  run('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', [user.id]);
  const token = randomToken();
  const now = Date.now();
  const mfaNeeded = config.security.requireMfa;
  const absolute = new Date(now + config.security.sessionAbsoluteHours * 3_600_000).toISOString();
  run(`INSERT INTO sessions(token_hash,user_id,mfa_passed,created_at,last_seen,expires_at,ip,user_agent) VALUES(?,?,?,?,?,?,?,?)`,
    [hashToken(token), user.id, mfaNeeded ? 0 : 1, nowIso(), nowIso(), absolute, ip, String(userAgent || '').slice(0, 200)]);
  setCookie(res, token, config.security.sessionAbsoluteHours * 3_600_000);
  audit({ user, action: 'auth.password_ok', ip, details: { mfaNeeded } });
  if (!mfaNeeded) run('UPDATE users SET last_login_at = ? WHERE id = ?', [nowIso(), user.id]);
  let enrollment = null;
  if (mfaNeeded && !user.mfa_enabled) {
    const secret = newTotpSecret();
    run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', [encrypt(secret), user.id]);
    enrollment = { secret, otpauth: otpauthUrl(secret, user.email) };
  }
  return { ok: true, mfaRequired: mfaNeeded, mfaEnrollment: enrollment };
}

export function verifyMfa(req, code) {
  const s = req.session;
  const user = get('SELECT * FROM users WHERE id = ?', [s.user_id]);
  const secret = user.mfa_secret_enc ? decrypt(user.mfa_secret_enc) : null;
  if (!secret || !verifyTotp(secret, code)) {
    audit({ user, action: 'auth.mfa', outcome: 'denied', ip: req.ip });
    return false;
  }
  run('UPDATE sessions SET mfa_passed = 1 WHERE token_hash = ?', [s.token_hash]);
  run('UPDATE users SET mfa_enabled = 1, last_login_at = ? WHERE id = ?', [nowIso(), user.id]);
  audit({ user, action: 'auth.login', ip: req.ip, details: { mfa: true } });
  return true;
}

export function logout(req, res) {
  if (req.session) run('UPDATE sessions SET revoked = 1 WHERE token_hash = ?', [req.session.token_hash]);
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  if (req.user) audit({ user: req.user, action: 'auth.logout', ip: req.ip });
}

/** Loads the session (if any). Enforces idle + absolute timeouts. */
export function sessionMiddleware(req, _res, next) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return next();
  const s = get('SELECT * FROM sessions WHERE token_hash = ?', [hashToken(token)]);
  if (!s || s.revoked) return next();
  const now = Date.now();
  const idleExpired = now - new Date(s.last_seen).getTime() > minutes(config.security.sessionIdleMinutes);
  if (idleExpired || now > new Date(s.expires_at).getTime()) {
    run('UPDATE sessions SET revoked = 1 WHERE token_hash = ?', [s.token_hash]);
    req.sessionExpired = true;
    return next();
  }
  // Polling endpoints don't count as activity, so an unattended screen still times out.
  if (!req.headers['x-background-poll']) run('UPDATE sessions SET last_seen = ? WHERE token_hash = ?', [nowIso(), s.token_hash]);
  const user = get('SELECT * FROM users WHERE id = ?', [s.user_id]);
  if (!user?.active) return next();
  req.session = s;
  if (s.mfa_passed) req.user = user;
  else req.pendingUser = user;
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: req.sessionExpired ? 'Session expired' : 'Not signed in', sessionExpired: !!req.sessionExpired });
  next();
}
export const requirePerm = (perm) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Not signed in' });
  if (!can(req.user, perm)) {
    audit({ user: req.user, action: 'access.denied', resourceType: 'permission', resourceId: perm, outcome: 'denied', ip: req.ip, details: { path: req.path } });
    return res.status(403).json({ error: 'You do not have permission for this action.' });
  }
  next();
};

/** CSRF defence in depth on top of SameSite=Strict: mutating requests must come from our JS. */
export function csrfGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path.startsWith('/api/webhooks/') || req.path.startsWith('/sandbox/')) return next();
  if (req.headers['x-requested-with'] !== 'agency-csr') return res.status(403).json({ error: 'Missing anti-CSRF header' });
  next();
}

export const activeSessions = () => all(`SELECT s.created_at, s.last_seen, s.ip, s.user_agent, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.revoked = 0 AND s.expires_at > ? ORDER BY s.last_seen DESC`, [nowIso()]);
export const revokeUserSessions = (userId) => run('UPDATE sessions SET revoked = 1 WHERE user_id = ?', [userId]);
