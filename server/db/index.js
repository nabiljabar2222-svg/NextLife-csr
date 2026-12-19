import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let db = null;

export function openDb(file = config.dbFile) {
  if (db) return db;
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(fs.readFileSync(path.join(here, 'schema.sql'), 'utf8'));
  migrate(db);
  return db;
}
// Columns added after first release: add them to databases created by an older version.
function migrate(conn) {
  const cols = new Set(conn.prepare('PRAGMA table_info(policies)').all().map((c) => c.name));
  for (const [col, type] of [['premium_status', 'TEXT'], ['paid_to_date', 'TEXT']]) if (!cols.has(col)) conn.exec(`ALTER TABLE policies ADD COLUMN ${col} ${type}`);
}
export function closeDb() { if (db) { stmts.clear(); db.close(); db = null; } }
const d = () => db || openDb();

// Named (@x) or positional (?) parameters. undefined -> null.
const clean = (p) => {
  if (p === undefined) return [];
  if (Array.isArray(p)) return p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
  const o = {};
  for (const [k, v] of Object.entries(p)) o[k] = v === undefined ? null : typeof v === 'boolean' ? Number(v) : v;
  return [o];
};
const stmts = new Map();
function prep(sql) {
  let s = stmts.get(sql);
  if (!s) {
    s = d().prepare(sql);
    s.setAllowUnknownNamedParameters(true); // lets one params object serve several statements
    if (stmts.size > 500) stmts.clear();
    stmts.set(sql, s);
  }
  return s;
}
export const all = (sql, p) => prep(sql).all(...clean(p)).map((r) => ({ ...r }));
export const get = (sql, p) => { const r = prep(sql).get(...clean(p)); return r ? { ...r } : null; };
export const run = (sql, p) => prep(sql).run(...clean(p));
export const exec = (sql) => d().exec(sql);

let depth = 0;
export function tx(fn) {
  const name = `sp${depth}`;
  d().exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
  depth++;
  try {
    const out = fn();
    depth--;
    d().exec(depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
    return out;
  } catch (e) {
    depth--;
    d().exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}`);
    throw e;
  }
}

export const nowIso = () => new Date().toISOString();

export const DEFAULT_SETTINGS = {
  pending_alert_days: '14',        // pending longer than this triggers an alert
  unpaid_alert_days: '10',         // issued-not-paid longer than this triggers an alert
  stale_record_days: '7',          // no carrier/CRM update for this long = "not updated recently"
  retention_conversation_days: '90',
  retention_audit_days: '2555',    // ~7 years
  retention_document_days: '2555',
  retention_notification_days: '180',
  portal_check_days: '3',         // open cases not checked in the carrier portal for this long are due
  crm_sync_minutes: '30',
  digest_hour_utc: '13',          // daily to-do list for CSRs (13:00 UTC = 8 AM Eastern)
};
export function getSetting(key) {
  const r = get('SELECT value FROM settings WHERE key = ?', [key]);
  return r ? r.value : DEFAULT_SETTINGS[key];
}
export function setSetting(key, value) {
  run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, String(value)]);
}
export const getSettingInt = (key) => parseInt(getSetting(key), 10);
