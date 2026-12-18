// Encrypted credential vault for carrier and CRM API credentials.
// Values are AES-256-GCM encrypted with the master key and are never returned
// by any API endpoint — only their names and rotation dates are.
import { get, run, all, nowIso } from '../db/index.js';
import { encrypt, decrypt } from './crypto.js';

export function putSecret(name, value, actor = null) {
  if (!/^[a-z0-9_.:-]{3,80}$/i.test(name)) throw new Error('Invalid secret name');
  const existing = get('SELECT name FROM secrets WHERE name = ?', [name]);
  if (existing) run('UPDATE secrets SET ciphertext=?, rotated_at=?, updated_by=? WHERE name=?', [encrypt(value), nowIso(), actor, name]);
  else run('INSERT INTO secrets(name,ciphertext,updated_by) VALUES(?,?,?)', [name, encrypt(value), actor]);
}
export function getSecret(name) {
  if (!name) return null;
  const r = get('SELECT ciphertext FROM secrets WHERE name = ?', [name]);
  return r ? decrypt(r.ciphertext) : null;
}
export const listSecrets = () => all('SELECT name, created_at, rotated_at, updated_by FROM secrets ORDER BY name');
export const deleteSecret = (name) => run('DELETE FROM secrets WHERE name = ?', [name]);
