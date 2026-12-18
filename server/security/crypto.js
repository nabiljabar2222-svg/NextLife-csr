// Encryption at rest (AES-256-GCM), blind indexes for searchable encrypted
// fields, password hashing (scrypt) and TOTP (RFC 6238) for MFA.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from '../config.js';

let MASTER = null;

function loadMasterKey() {
  if (MASTER) return MASTER;
  let b64 = config.security.masterKey;
  if (!b64) {
    // Development only: generate a local key file. Production refuses to boot without APP_MASTER_KEY.
    const keyFile = path.join(DATA_DIR, '.dev-master-key');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(keyFile)) {
      fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
      console.warn('[security] No APP_MASTER_KEY set — generated a development key in data/.dev-master-key');
    }
    b64 = fs.readFileSync(keyFile, 'utf8').trim();
  }
  // Either 32 random bytes in base64, or any random secret of 32+ characters (e.g. one a
  // hosting dashboard generates), which is hashed to 32 bytes.
  let raw = /^[A-Za-z0-9+/]{43}=$/.test(b64) ? Buffer.from(b64, 'base64') : null;
  if (!raw || raw.length !== 32) {
    if (b64.length < 32) throw new Error('APP_MASTER_KEY must be a random secret of at least 32 characters');
    raw = crypto.createHash('sha256').update(`agency-csr:master:${b64}`).digest();
  }
  // Derive separate keys per purpose so one key is never used for two jobs.
  MASTER = {
    enc: Buffer.from(crypto.hkdfSync('sha256', raw, Buffer.alloc(0), 'agency-csr:enc:v1', 32)),
    idx: Buffer.from(crypto.hkdfSync('sha256', raw, Buffer.alloc(0), 'agency-csr:blind-index:v1', 32)),
    sess: Buffer.from(crypto.hkdfSync('sha256', raw, Buffer.alloc(0), 'agency-csr:session:v1', 32)),
  };
  return MASTER;
}

/** Encrypt a string. Output: "v1:<iv>:<tag>:<ciphertext>" (base64 parts). */
export function encrypt(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const { enc } = loadMasterKey();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', enc, iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

export function decrypt(token) {
  if (!token) return null;
  const [v, iv, tag, ct] = token.split(':');
  if (v !== 'v1') throw new Error('Unknown ciphertext version');
  const { enc } = loadMasterKey();
  const d = crypto.createDecipheriv('aes-256-gcm', enc, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

export function encryptBuffer(buf) {
  const { enc } = loadMasterKey();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', enc, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function decryptBuffer(buf) {
  const { enc } = loadMasterKey();
  const d = crypto.createDecipheriv('aes-256-gcm', enc, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
}

/** Deterministic keyed hash so encrypted emails/phones can still be searched by exact match. */
export function blindIndex(kind, value) {
  if (!value) return null;
  const norm = kind === 'phone' ? String(value).replace(/\D/g, '').slice(-10) : String(value).trim().toLowerCase();
  if (!norm) return null;
  return crypto.createHmac('sha256', loadMasterKey().idx).update(`${kind}:${norm}`).digest('hex');
}

export function hashToken(token) {
  return crypto.createHmac('sha256', loadMasterKey().sess).update(token).digest('hex');
}

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

// ---- passwords -------------------------------------------------------------
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const dk = crypto.scryptSync(pw, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${salt.toString('base64')}$${dk.toString('base64')}`;
}
export function verifyPassword(pw, stored) {
  if (!stored) return false;
  const [alg, N, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const dk = crypto.scryptSync(pw, Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: 8, p: 1 });
  return crypto.timingSafeEqual(dk, expected);
}
export function passwordPolicyError(pw) {
  if (!pw || pw.length < 12) return 'Password must be at least 12 characters.';
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw)) return 'Password needs upper case, lower case and a digit.';
  return null;
}

// ---- TOTP (RFC 6238) -------------------------------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newTotpSecret() {
  const bytes = crypto.randomBytes(20);
  let bits = '', out = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}
function b32decode(s) {
  let bits = '';
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const v = B32.indexOf(ch);
    if (v < 0) continue;
    bits += v.toString(2).padStart(5, '0');
  }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
export function totp(secret, t = Date.now(), step = 30) {
  const counter = Math.floor(t / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
  return code;
}
export function verifyTotp(secret, code, window = 1) {
  if (!/^\d{6}$/.test(String(code || ''))) return false;
  for (let w = -window; w <= window; w++) {
    const c = totp(secret, Date.now() + w * 30_000);
    if (crypto.timingSafeEqual(Buffer.from(c), Buffer.from(String(code)))) return true;
  }
  return false;
}
export const otpauthUrl = (secret, label) =>
  `otpauth://totp/${encodeURIComponent('Agency AI CSR:' + label)}?secret=${secret}&issuer=${encodeURIComponent('Agency AI CSR')}`;
