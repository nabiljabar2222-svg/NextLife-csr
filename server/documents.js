// Secure document storage for carrier correspondence. Files are encrypted at
// rest (AES-256-GCM). Text correspondence gets an automated extraction that is
// always marked as needing human review — it never changes a policy by itself.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, get, run } from './db/index.js';
import { DATA_DIR } from './config.js';
import { encryptBuffer, decryptBuffer } from './security/crypto.js';
import { audit } from './audit/audit.js';
import { scopeSql } from './auth/rbac.js';

const DOC_DIR = path.join(DATA_DIR, 'documents');
const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED = /\.(pdf|txt|eml|csv|xlsx|png|jpe?g|tiff?)$/i;

function extract(text) {
  const policyNumbers = all('SELECT id, policy_number, application_number FROM policies')
    .filter((p) => (p.policy_number && text.includes(p.policy_number)) || (p.application_number && text.includes(p.application_number)));
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const pickLines = (re) => lines.filter((l) => re.test(l)).slice(0, 5);
  return {
    kind: 'automated_extraction',
    needsHumanReview: true,
    note: 'Automated text extraction. Not a carrier decision record until a person verifies it against the document.',
    matchedPolicies: policyNumbers.map((p) => p.id),
    decisionLines: pickLines(/declin|postpon|approved|rated|table \d|not taken|withdraw|lapse|cancel/i),
    requirementLines: pickLines(/require|outstanding|please (provide|submit|send)|missing|signature|APS|attending physician/i),
  };
}

export function storeDocument({ buffer, filename, mime, policyId, carrierId, user }) {
  if (!ALLOWED.test(filename)) throw Object.assign(new Error('File type not allowed'), { status: 400 });
  if (buffer.length > MAX_BYTES) throw Object.assign(new Error('File too large (10 MB max)'), { status: 413 });
  fs.mkdirSync(DOC_DIR, { recursive: true, mode: 0o700 });
  const id = `DOC-${crypto.randomBytes(8).toString('hex')}`;
  const storage = path.join(DOC_DIR, `${id}.bin`);
  fs.writeFileSync(storage, encryptBuffer(buffer), { mode: 0o600 });
  const isText = /\.(txt|eml|csv)$/i.test(filename);
  const ex = isText ? extract(buffer.toString('utf8')) : { kind: 'none', needsHumanReview: true, note: 'Binary document stored; no automated extraction in this MVP (OCR is a planned add-on).' };
  const linked = policyId || (ex.matchedPolicies?.length === 1 ? ex.matchedPolicies[0] : null);
  run(`INSERT INTO documents(id,policy_id,carrier_id,filename,mime,size,sha256,storage_path,extracted_json,uploaded_by) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    [id, linked, carrierId || null, path.basename(filename).slice(0, 200), mime || null, buffer.length, crypto.createHash('sha256').update(buffer).digest('hex'), storage, JSON.stringify(ex), user.id]);
  audit({ user, action: 'document.upload', resourceType: 'document', resourceId: id, details: { filename, size: buffer.length, policyId: linked } });
  return { id, policyId: linked, extraction: ex };
}

export function readDocument(user, id) {
  const d = get('SELECT * FROM documents WHERE id = ?', [id]);
  if (!d) return null;
  if (d.policy_id) {
    const s = scopeSql(user);
    if (!get(`SELECT 1 AS ok FROM policies p WHERE p.id = ? AND ${s.sql}`, [d.policy_id, ...s.params])) return null;
  } else if (!['owner', 'admin', 'csr'].includes(user.role)) return null;
  audit({ user, action: 'document.download', resourceType: 'document', resourceId: id });
  return { meta: d, buffer: decryptBuffer(fs.readFileSync(d.storage_path)) };
}

export const documentsForPolicy = (policyId) =>
  all('SELECT id, filename, mime, size, extracted_json, created_at FROM documents WHERE policy_id = ? ORDER BY created_at DESC', [policyId])
    .map((d) => ({ ...d, extraction: JSON.parse(d.extracted_json || '{}') }));
