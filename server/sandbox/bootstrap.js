// First boot in demo mode: seed the sandbox agency, then load data through the
// real paths: PolicyTek stand-in sync, then the CSR portal check-ins on record.
import { isSeeded, seedDemo, readPortalEntries } from './seedDemo.js';
import { syncFromCrm } from '../crm/crmService.js';
import { ingestPortalEntry } from '../sync/carrierSync.js';
import { get } from '../db/index.js';

export async function bootstrapDemo() {
  if (isSeeded()) return;
  const t0 = Date.now();
  const s = seedDemo();
  console.log(`[demo] seeded ${s.policies} sandbox records`);
  const crm = await syncFromCrm({ trigger: 'initial', full: true });
  console.log(`[demo] CRM sync: ${crm.records} records`);
  let n = 0;
  for (const { crmRecordId, enteredBy, carrier: _c, ...entry } of readPortalEntries()) {
    const p = get('SELECT id FROM policies WHERE crm_record_id = ?', [crmRecordId]);
    if (!p) continue;
    await ingestPortalEntry(p.id, entry, { enteredBy, trigger: 'initial' });
    n++;
  }
  console.log(`[demo] ${n} carrier portal check-ins loaded`);
  const { loadSampleEmails } = await import('./sampleEmails.js');
  const em = await loadSampleEmails();
  console.log(`[demo] ${em.emails} sample carrier emails: ${JSON.stringify(em.byOutcome)}`);
  console.log(`[demo] ready in ${Date.now() - t0} ms`);
}
