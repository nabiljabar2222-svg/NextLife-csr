// Carrier integration registry: maps a carrier row to its adapter class.
// To add a carrier: write an adapter in ./adapters, add it here, add a status
// map in ./status-maps/<CODE>.json and insert a `carriers` row (or use the UI).
import { all, get } from '../db/index.js';
import { getSecret } from '../security/vault.js';
import { CANONICAL_FIELDS } from './CarrierAdapter.js';
import SummitApiAdapter from './adapters/summitApi.js';
import HarborviewApiAdapter from './adapters/harborviewApi.js';
import PinecrestFeedAdapter from './adapters/pinecrestFeed.js';
import BluewaterReportAdapter from './adapters/bluewaterReport.js';
import PortalPlaceholderAdapter from './adapters/portalPlaceholder.js';

import { ManualPortalAdapter } from './adapters/manualPortal.js';

export const ADAPTERS = {
  manual_portal: ManualPortalAdapter,
  summit_api: SummitApiAdapter,
  harborview_api: HarborviewApiAdapter,
  pinecrest_feed: PinecrestFeedAdapter,
  bluewater_report: BluewaterReportAdapter,
  portal_placeholder: PortalPlaceholderAdapter,
};

export function adapterFor(carrier) {
  const C = ADAPTERS[carrier.adapter];
  if (!C) throw new Error(`No adapter "${carrier.adapter}" registered for ${carrier.code}`);
  return new C(carrier, { getSecret });
}

export const getCarrier = (idOrCode) => get('SELECT * FROM carriers WHERE id = ? OR code = ?', [idOrCode, idOrCode]);
export const listCarriers = () => all('SELECT * FROM carriers ORDER BY name');

/** Capability matrix used by the UI and to label fields as "unavailable from carrier". */
export function capabilityMatrix() {
  return listCarriers().map((c) => {
    let caps = [];
    try { caps = adapterFor(c).capabilities; } catch { /* unknown adapter */ }
    return {
      carrierId: c.id, code: c.code, name: c.name, integrationType: c.integration_type, accessStatus: c.access_status, manual: c.integration_type === 'manual_entry',
      fields: Object.fromEntries(Object.keys(CANONICAL_FIELDS).map((f) => [f, caps.includes(f)])),
    };
  });
}
