// A live install must never run on top of the demo's sample data. If the database on this disk was
// filled by demo mode (it has the demo's sign-ins), the whole data folder is moved aside into a
// backup folder before the database opens, so the live first run starts clean and creates the owner.
// Nothing is deleted: the backup folder can be removed by hand once it is not needed.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config, DATA_DIR } from '../config.js';

const DEMO_SIGNIN = /@demo-agency\.test$/i;

export function hasDemoData(file = config.dbFile) {
  if (!fs.existsSync(file)) return false;
  let conn;
  try {
    conn = new DatabaseSync(file);
    const t = conn.prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'users'`).get();
    if (!t) return false;
    return conn.prepare('SELECT email FROM users').all().some((u) => DEMO_SIGNIN.test(u.email || ''));
  } catch { return false; } finally { try { conn?.close(); } catch { /* ignore */ } }
}

export function setAsideDemoData() {
  if (config.demoMode || !hasDemoData()) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(DATA_DIR, `demo-backup-${stamp}`);
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(DATA_DIR)) {
    if (name.startsWith('demo-backup-') || name === 'lost+found') continue;
    try { fs.renameSync(path.join(DATA_DIR, name), path.join(dest, name)); } catch (e) { console.log(`[setup] could not move ${name}: ${e.message}`); }
  }
  console.log('[setup] This disk held the demo\'s sample data. It was moved to');
  console.log(`[setup] ${dest} and the live site starts empty.`);
  return dest;
}
