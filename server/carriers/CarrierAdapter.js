// Base class for carrier integrations. One adapter per carrier: adding a
// carrier means adding an adapter + a status map, nothing else changes.
//
// Canonical record every adapter returns (fields a carrier does not supply
// must be left `undefined`, never invented):
// {
//   policyNumber, applicationNumber,
//   insured: { first, last },          writingAgentNumber,
//   productName, submittedDate, statusRaw, statusDate,
//   issueDate, effectiveDate, deliveryDate,
//   firstPremium: { status: 'received'|'not_received'|null, date, amount },
//   underwritingStatus, underwritingClass,
//   decisionReason,      // verbatim carrier explanation
//   cancellationReason, withdrawalReason, actionRequired,
//   requirements: [{ code, description, status: 'outstanding'|'received'|'waived'|'in_review', responsible, orderedDate, receivedDate }],
//   commissions: [{ amount, kind, statementDate }],
//   faceAmount, annualPremium,
//   carrierUpdatedAt,    // carrier's own timestamp for this record
// }

export const CANONICAL_FIELDS = {
  insured:            'Insured / client name',
  writingAgentNumber: 'Writing agent',
  policyNumber:       'Policy number',
  applicationNumber:  'Application number',
  productName:        'Product name',
  submittedDate:      'Application submission date',
  statusRaw:          'Current application status',
  issueDate:          'Policy issue date',
  effectiveDate:      'Policy effective date',
  deliveryDate:       'Policy delivery date',
  firstPremium:       'First premium payment status',
  premiumStatus:      'Ongoing premium status (current / grace / past due / lapsed)',
  paidToDate:         'Paid-to date',
  requirements:       'Outstanding requirements',
  underwritingStatus: 'Underwriting status',
  underwritingClass:  'Underwriting class / rating',
  decisionReason:     'Reason for decline / non-issuance',
  cancellationReason: 'Reason for cancellation',
  withdrawalReason:   'Reason for withdrawal',
  actionRequired:     'Action required from agent / client',
  commissions:        'Commissions',
  faceAmount:         'Face amount',
  annualPremium:      'Premium',
};

export class CarrierAdapterError extends Error {
  constructor(message, { retryable = false, code = 'adapter_error' } = {}) {
    super(message);
    this.retryable = retryable;
    this.code = code;
  }
}

export class CarrierAdapter {
  /** @param {object} carrier row from `carriers`; @param {object} ctx { getSecret, settings } */
  constructor(carrier, ctx) {
    this.carrier = carrier;
    this.ctx = ctx;
    this.settings = JSON.parse(carrier.settings_json || '{}');
  }
  /** Fields this carrier actually supplies. Anything else shows as "unavailable from carrier". */
  get capabilities() { return []; }
  get supportsPull() { return true; }
  get supportsUpload() { return false; }
  get supportsWebhooks() { return false; }
  get sourceLabel() { return `carrier:${this.carrier.code} ${this.carrier.integration_type}`; }

  assertPermitted() {
    if (this.carrier.access_status !== 'approved') {
      throw new CarrierAdapterError(
        `Access to ${this.carrier.name} via ${this.carrier.integration_type} is "${this.carrier.access_status}". ` +
        'No data is retrieved until the carrier has explicitly approved this integration.', { code: 'not_permitted' });
    }
  }
  /** Pull records changed since `since` (ISO) — or all when null. */
  async fetchRecords(/* { since } */) { throw new CarrierAdapterError('Pull not supported for this carrier', { code: 'unsupported' }); }
  /** Parse a carrier-provided report file. */
  async parseUpload(/* buffer, filename */) { throw new CarrierAdapterError('Report upload not supported for this carrier', { code: 'unsupported' }); }
  /** Verify + parse a webhook. Return canonical records (or [] to trigger a targeted pull). */
  async parseWebhook(/* rawBody, headers */) { throw new CarrierAdapterError('Webhooks not supported', { code: 'unsupported' }); }
  async healthCheck() { return { ok: true, message: 'No health check implemented' }; }
}
