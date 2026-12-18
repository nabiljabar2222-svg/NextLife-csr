// Portal integration placeholder. Portal automation is only ever enabled for a
// carrier that has explicitly permitted it in writing (and its terms of use
// allow it). Until then this adapter refuses to run and the carrier is covered
// by report uploads and correspondence documents instead.
import { CarrierAdapter, CarrierAdapterError } from '../CarrierAdapter.js';

export default class PortalPlaceholderAdapter extends CarrierAdapter {
  get capabilities() { return []; }
  async fetchRecords() {
    this.assertPermitted();
    throw new CarrierAdapterError(
      `${this.carrier.name}: carrier approved portal access, but no portal connector has been built yet. ` +
      'Implement it against the carrier-approved method (e.g. their agent data export) before enabling.', { code: 'not_implemented' });
  }
  async healthCheck() {
    return { ok: false, message: `Access status: ${this.carrier.access_status}. ${this.carrier.access_notes || ''}`.trim() };
  }
}
