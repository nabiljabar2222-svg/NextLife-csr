// Generic REST CRM adapter driven by a field-mapping file (crm-mapping.json).
// It is what talks to the sandbox CRM; a production CRM (Salesforce, HubSpot,
// AgencyBloc, Radius, a custom system…) gets its own adapter implementing the
// same five methods, after its API, schema, auth and permissions are inspected.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export class CrmError extends Error {
  constructor(msg, { status = null, retryable = false } = {}) { super(msg); this.status = status; this.retryable = retryable; }
}

export default class RestCrmAdapter {
  constructor({ baseUrl, token, recordUrlTemplate, mappingFile, authHeader = 'Authorization', authPrefix = 'Bearer' }) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.authHeader = authHeader;
    this.authPrefix = authPrefix;
    this.recordUrlTemplate = recordUrlTemplate;
    this.mapping = JSON.parse(fs.readFileSync(mappingFile || path.join(here, '..', 'crm-mapping.json'), 'utf8'));
  }

  async #req(method, p, body) {
    if (!this.token) throw new CrmError('CRM credential missing from vault');
    if (!this.baseUrl) throw new CrmError('CRM API address is not set');
    const res = await fetch(new URL(p, this.baseUrl), {
      method,
      headers: { [this.authHeader]: this.authPrefix ? `${this.authPrefix} ${this.token}` : this.token, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new CrmError(`CRM ${method} ${p} failed: ${res.status} ${text.slice(0, 200)}`, { status: res.status, retryable: res.status >= 500 || res.status === 429 });
    }
    return res.json();
  }

  /** Architecture / permission discovery: what objects, fields and scopes this credential has. */
  async describe() { return this.#req('GET', 'meta'); }

  async listPolicyRecords({ updatedSince } = {}) {
    const out = [];
    let page = 1;
    for (let guard = 0; guard < 1000; guard++) {
      const q = new URLSearchParams({ page: String(page) });
      if (updatedSince) q.set('updated_since', updatedSince);
      const body = await this.#req('GET', `${this.mapping.object}?${q}`);
      for (const r of body.results) out.push(this.toCanonical(r));
      if (!body.next) break;
      page = body.next;
    }
    return out;
  }

  async getPolicyRecord(id) { return this.toCanonical(await this.#req('GET', `${this.mapping.object}/${encodeURIComponent(id)}`)); }

  /** changes: { canonicalField: value }. Returns the record as the CRM stored it. */
  async updatePolicyRecord(id, changes) {
    const fields = {};
    for (const [k, v] of Object.entries(changes)) {
      const crmField = this.mapping.fields[k];
      if (!crmField) throw new CrmError(`Field "${k}" is not mapped to a CRM field`);
      if (!this.mapping.writable.includes(k)) throw new CrmError(`Field "${k}" is not writable through this integration`);
      fields[crmField] = v;
    }
    return this.toCanonical(await this.#req('PATCH', `${this.mapping.object}/${encodeURIComponent(id)}`, { fields }));
  }

  recordUrl(id) { return this.recordUrlTemplate.replace('{id}', encodeURIComponent(id)); }

  toCanonical(r) {
    const f = r.fields || {};
    const out = { crmRecordId: r.id, updatedAt: r.updated_at, contact: {
      crmContactId: r.contact?.id, first: r.contact?.first_name, last: r.contact?.last_name,
      email: r.contact?.email, phone: r.contact?.phone, dob: r.contact?.dob, state: r.contact?.state,
    }, ownerEmail: r.owner?.email, ownerName: r.owner?.name };
    for (const [canon, crmField] of Object.entries(this.mapping.fields)) out[canon] = f[crmField] ?? null;
    return out;
  }
}
