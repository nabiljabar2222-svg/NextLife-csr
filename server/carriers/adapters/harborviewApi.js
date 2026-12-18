// Harborview Life (Demo) — OAuth2 client-credentials API using numeric type codes.
// This carrier does not supply delivery date, commissions or agent action text.
import { CarrierAdapter, CarrierAdapterError } from '../CarrierAdapter.js';

const REQ_STATUS = { Outstanding: 'outstanding', Received: 'received', Waived: 'waived', 'In Review': 'in_review' };

export default class HarborviewApiAdapter extends CarrierAdapter {
  #token = null;
  #tokenExp = 0;

  get capabilities() {
    return ['insured', 'writingAgentNumber', 'policyNumber', 'applicationNumber', 'productName', 'submittedDate', 'statusRaw',
      'issueDate', 'effectiveDate', 'firstPremium', 'requirements', 'underwritingStatus', 'underwritingClass', 'decisionReason',
      'cancellationReason', 'withdrawalReason', 'faceAmount', 'annualPremium'];
  }

  async #auth() {
    if (this.#token && Date.now() < this.#tokenExp - 30_000) return this.#token;
    const creds = this.ctx.getSecret(this.carrier.credential_ref); // stored as "client_id:client_secret"
    if (!creds) throw new CarrierAdapterError(`Missing credential "${this.carrier.credential_ref}"`, { code: 'no_credentials' });
    const [id, secret] = creds.split(':');
    const res = await fetch(new URL('oauth/token', this.settings.base_url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64') },
      body: 'grant_type=client_credentials&scope=policy.read',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new CarrierAdapterError(`Harborview OAuth failed (${res.status})`, { code: 'auth', retryable: res.status >= 500 });
    const t = await res.json();
    this.#token = t.access_token;
    this.#tokenExp = Date.now() + (t.expires_in || 3600) * 1000;
    return this.#token;
  }

  async fetchRecords({ since } = {}) {
    this.assertPermitted();
    const token = await this.#auth();
    const url = new URL('api/v1/policies', this.settings.base_url);
    if (since) url.searchParams.set('modifiedAfter', since);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    if (res.status >= 500 || res.status === 429) throw new CarrierAdapterError(`Harborview API unavailable (${res.status})`, { retryable: true });
    if (!res.ok) throw new CarrierAdapterError(`Harborview API error ${res.status}`);
    const body = await res.json();
    return (body.Policies || []).map((p) => this.toCanonical(p));
  }

  toCanonical(p) {
    const fa = p.Underwriting?.FinalAction;
    const tc = String(p.PolicyStatus?.tc ?? '');
    const prem = p.InitialPremium;
    return {
      policyNumber: p.PolNumber || undefined,
      applicationNumber: p.ApplicationInfo?.TrackingID,
      insured: { first: p.Insured?.GivenName, last: p.Insured?.Surname },
      writingAgentNumber: p.Producer?.CarrierCode,
      productName: p.ProductName,
      faceAmount: p.FaceAmt,
      annualPremium: p.AnnualPremAmt,
      submittedDate: p.ApplicationInfo?.SubmissionDate,
      statusRaw: tc,
      statusRawLabel: p.PolicyStatus?.value,
      statusDate: p.StatusChangeDate,
      issueDate: p.IssueDate ?? null,
      effectiveDate: p.EffDate ?? null,
      firstPremium: prem ? { status: prem.Status === 'Paid' ? 'received' : prem.Status === 'Unpaid' ? 'not_received' : null, date: prem.PaidDate || null, amount: prem.Amount ?? null } : { status: null, date: null, amount: null },
      underwritingStatus: p.Underwriting?.Status ?? null,
      underwritingClass: p.Underwriting?.RateClass ?? null,
      decisionReason: fa?.ReasonText ?? null,
      cancellationReason: tc === '29' ? (p.TerminationReason ?? null) : null,
      withdrawalReason: tc === '27' ? (p.TerminationReason ?? null) : null,
      requirements: (p.Requirements || []).map((r) => ({
        code: String(r.ReqCode?.tc ?? ''), description: r.Description, status: REQ_STATUS[r.ReqStatus] || 'outstanding',
        responsible: (r.ResponsibleParty || 'unknown').toLowerCase(), orderedDate: r.RequestedDate || null, receivedDate: r.FulfilledDate || null,
      })),
      carrierUpdatedAt: p.LastModified,
    };
  }

  async healthCheck() {
    try { await this.#auth(); return { ok: true, message: 'OAuth token issued' }; }
    catch (e) { return { ok: false, message: e.message }; }
  }
}
