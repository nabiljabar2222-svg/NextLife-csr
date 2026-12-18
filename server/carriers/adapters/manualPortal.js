// Carriers with no API or data feed connected: a CSR looks the case up in the
// carrier's agent portal and records what it shows. Each entry is a canonical
// carrier record like any other, so it is normalized, timestamped, reconciled
// against the CRM and can raise alerts. Fields the CSR leaves blank are left
// untouched (a partial update), never treated as "none".
import { CarrierAdapter, CANONICAL_FIELDS } from '../CarrierAdapter.js';

export class ManualPortalAdapter extends CarrierAdapter {
  get capabilities() { return this.entryFields || Object.keys(CANONICAL_FIELDS); }
  get supportsPull() { return false; }
  get manual() { return true; }
  get sourceLabel() { return `carrier:${this.carrier.code} portal${this.enteredBy ? ` — entered by ${this.enteredBy}` : ''}`; }

  /** Adapter instance scoped to one CSR entry: only the fields the CSR filled in count as reported. */
  forEntry(fields, enteredBy) {
    const a = new ManualPortalAdapter(this.carrier, this.ctx);
    a.entryFields = fields; a.enteredBy = enteredBy;
    return a;
  }
  async healthCheck() { return { ok: true, message: 'Manual portal check-ins; nothing to connect.' }; }
}
