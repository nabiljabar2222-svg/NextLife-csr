// Summit Life (Demo) — official REST API with API-key auth, paging and signed webhooks.
import crypto from 'node:crypto';
import { CarrierAdapter, CarrierAdapterError } from '../CarrierAdapter.js';

const REQ_STATUS = { OPEN: 'outstanding', RECEIVED: 'received', WAIVED: 'waived', REVIEW: 'in_review' };

export default class SummitApiAdapter extends CarrierAdapter {
  get capabilities() {
    return ['insured', 'writingAgentNumber', 'policyNumber', 'applicationNumber', 'productName', 'submittedDate', 'statusRaw',
      'issueDate', 'effectiveDate', 'deliveryDate', 'firstPremium', 'requirements', 'underwritingStatus', 'underwritingClass',
      'decisionReason', 'cancellationReason', 'withdrawalReason', 'actionRequired', 'commissions', 'faceAmount', 'annualPremium'];
  }
  get supportsWebhooks() { return true; }

  async #request(pathAndQuery) {
    const apiKey = this.ctx.getSecret(this.carrier.credential_ref);
    if (!apiKey) throw new CarrierAdapterError(`Missing credential "${this.carrier.credential_ref}" in the vault`, { code: 'no_credentials' });
    const res = await fetch(new URL(pathAndQuery, this.settings.base_url), {
      headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 401 || res.status === 403) throw new CarrierAdapterError(`Summit API rejected credentials (${res.status})`, { code: 'auth' });
    if (res.status === 429 || res.status >= 500) throw new CarrierAdapterError(`Summit API unavailable (${res.status})`, { retryable: true });
    if (!res.ok) throw new CarrierAdapterError(`Summit API error ${res.status}`);
    return res.json();
  }

  async fetchRecords({ since } = {}) {
    this.assertPermitted();
    const out = [];
    let page = 1;
    for (let guard = 0; guard < 500; guard++) {
      const q = new URLSearchParams({ page: String(page), page_size: '100' });
      if (since) q.set('updated_since', since);
      const body = await this.#request(`v2/cases?${q}`);
      for (const c of body.data || []) out.push(this.toCanonical(c));
      if (!body.next_page) break;
      page = body.next_page;
    }
    return out;
  }

  toCanonical(c) {
    const ip = c.initial_premium;
    return {
      policyNumber: c.policy_no || undefined,
      applicationNumber: c.case_id,
      insured: { first: c.insured?.first_name, last: c.insured?.last_name },
      writingAgentNumber: c.agent?.writing_number,
      productName: c.product?.name,
      faceAmount: c.face_amount,
      annualPremium: c.annual_premium,
      submittedDate: c.app_received_date,
      statusRaw: c.status?.code,
      statusDate: c.status?.as_of,
      issueDate: c.dates?.issued ?? null,
      effectiveDate: c.dates?.effective ?? null,
      deliveryDate: c.dates?.delivered ?? null,
      firstPremium: ip ? { status: ip.received === true ? 'received' : ip.received === false ? 'not_received' : null, date: ip.received_date || null, amount: ip.amount ?? null } : { status: null, date: null, amount: null },
      underwritingStatus: c.underwriting?.status ?? null,
      underwritingClass: c.underwriting?.risk_class ?? null,
      decisionReason: c.underwriting?.decision_reason ?? null,
      cancellationReason: c.termination?.reason ?? null,
      withdrawalReason: c.withdrawal?.reason ?? null,
      actionRequired: c.agent_action_required ?? null,
      requirements: (c.requirements || []).map((r) => ({
        code: r.req_code, description: r.description, status: REQ_STATUS[r.status] || 'outstanding',
        responsible: (r.owner || 'unknown').toLowerCase(), orderedDate: r.ordered || null, receivedDate: r.received || null,
      })),
      commissions: (c.commissions || []).map((x) => ({ amount: x.amount, kind: x.type, statementDate: x.statement_date })),
      carrierUpdatedAt: c.last_updated,
    };
  }

  /** Webhook: HMAC-SHA256 of the raw body with the shared webhook secret. */
  async parseWebhook(rawBody, headers) {
    this.assertPermitted();
    const secret = this.ctx.getSecret(this.settings.webhook_secret_ref);
    if (!secret) throw new CarrierAdapterError('Webhook secret not configured', { code: 'no_credentials' });
    const sig = String(headers['x-summit-signature'] || '');
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      throw new CarrierAdapterError('Invalid webhook signature', { code: 'bad_signature' });
    }
    const evt = JSON.parse(rawBody.toString('utf8'));
    if (evt.event !== 'case.updated' || !evt.case) return [];
    return [this.toCanonical(evt.case)];
  }

  async healthCheck() {
    try { await this.#request('v2/ping'); return { ok: true, message: 'API reachable, credentials accepted' }; }
    catch (e) { return { ok: false, message: e.message }; }
  }
}
