// Reset the demo database and sandbox systems. The next `npm start` re-seeds
// and re-syncs everything through the integration path.
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from '../server/config.js';

if (!config.demoMode) { console.error('Refusing: DEMO_MODE is off (or NODE_ENV=production).'); process.exit(1); }
for (const f of [config.dbFile, `${config.dbFile}-wal`, `${config.dbFile}-shm`]) fs.rmSync(f, { force: true });
for (const d of ['sandbox', 'feeds', 'inbox', 'documents']) fs.rmSync(path.join(DATA_DIR, d), { recursive: true, force: true });
console.log('Demo data cleared. Run `npm start` to re-seed.');
