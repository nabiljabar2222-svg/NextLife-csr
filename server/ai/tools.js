// AI tools. Each tool runs as the signed-in user through the scoped reporting
// layer, so the assistant can never see or touch data the user cannot.
// Every tool returns:
//   model:   compact JSON the language model reads
//   display: structured blocks the UI renders directly (tables are never
//            re-typed by the model, so rows cannot be invented)
import crypto from 'node:crypto';
import { all, get, run, getSettingInt } from '../db/index.js';
import { can, visibleAgentIds } from '../auth/rbac.js';
import { audit } from '../audit/audit.js';
import { searchPolicies, getPolicyDetail, overview, productionBy, problemApplications, searchClients, listDiscrepancies, resolveDateRange, findPolicies } from '../reporting/queries.js';
import { STATUS, STATUS_LABEL, GROUPS } from '../normalization/statuses.js';
import { crmStageFor } from '../normalization/normalizer.js';
import { describeDiscrepancyValue, RECONCILED_FIELDS } from '../sync/reconcile.js';

export const POLICY_COLUMNS = [
  { key: 'client', label: 'Client' }, { key: 'agent', label: 'Agent' }, { key: 'carrier', label: 'Carrier' },
  { key: 'policyNumber', label: 'Policy #' }, { key: 'statusLabel', label: 'Status' }, { key: 'statusDate', label: 'Status date' },
  { key: 'outstandingIssue', label: 'Outstanding issue' }, { key: 'nextAction', label: 'Suggested next action' },
  { key: 'source', label: 'Source · as of' },
];

const NICK = { mike: 'michael', mikey: 'michael', bob: 'robert', rob: 'robert', bill: 'william', will: 'william', jim: 'james', jimmy: 'james',
  tom: 'thomas', liz: 'elizabeth', beth: 'elizabeth', kate: 'katherine', katie: 'katherine', dan: 'daniel', danny: 'daniel', chris: 'christopher',
  alex: 'alexander', jen: 'jennifer', jenny: 'jennifer', tony: 'anthony', steve: 'steven', dave: 'david', joe: 'joseph', nick: 'nicholas',
  matt: 'matthew', sam: 'samantha', rick: 'richard', dick: 'richard', pat: 'patricia', sue: 'susan', andy: 'andrew', ben: 'benjamin', greg: 'gregory' };

/** Resolve a loose agent reference among agents the user may see. */
export function resolveAgents(user, name) {
  if (!name) return [];
  const ids = visibleAgentIds(user);
  const agents = ids === null ? all('SELECT id, name FROM agents') : ids.length ? all(`SELECT id, name FROM agents WHERE id IN (${ids.map(() => '?').join(',')})`, ids) : [];
  const q = String(name).toLowerCase().replace(/^agent\s+/, '').trim();
  const qn = NICK[q] || q;
  return agents.filter((a) => {
    const n = a.name.toLowerCase();
    const parts = n.split(/\s+/);
    return n === q || parts.includes(q) || parts.includes(qn) || n.includes(q) || parts.some((p) => NICK[p] === qn);
  });
}

export function resolveCarrier(name) {
  if (!name) return [];
  const q = String(name).toLowerCase();
  return all('SELECT id, code, name FROM carriers').filter((c) => c.code.toLowerCase() === q || c.name.toLowerCase().includes(q) || q.includes(c.name.toLowerCase().split(' ')[0]));
}

const srcLabel = (r) => `${r.statusSource === 'crm' ? 'CRM' : (r.statusSource || '').replace(/^carrier:/, '')} · ${(r.lastCarrierUpdate || r.lastCrmUpdate || '').slice(0, 10) || 'n/a'}`;

function policyTable(title, result, note) {
  return {
    type: 'table', kind: 'policies', title, columns: POLICY_COLUMNS, total: result.total, truncated: result.truncated, note,
    rows: result.rows.map((r) => ({ ...r, policyNumber: r.policyNumber || `App ${r.applicationNumber}`, source: srcLabel(r) })),
  };
}
const forModel = (rows, max = 40) => rows.slice(0, max).map((r) => ({
  policy_id: r.id, client: r.client, agent: r.agent, carrier: r.carrier, policy: r.policyNumber || `App ${r.applicationNumber}`,
  status: r.statusLabel, carrier_status: r.carrierStatus, status_date: r.statusDate, days_pending: r.daysPending,
  outstanding_issue: r.outstandingIssue, suggested_next_action: r.nextAction, source: srcLabel(r), needs_review: r.needsReview || undefined,
}));

const DATE_RANGES = ['today', 'this_week', 'last_7_days', 'this_month', 'last_month', 'last_30_days', 'this_year', 'custom', 'all'];
const rangeProp = (desc) => ({ type: 'string', enum: DATE_RANGES, description: desc });

function clarifyAgents(matches, name) {
  return {
    model: { needs_clarification: true, message: `"${name}" matches more than one agent`, options: matches.map((m) => m.name) },
    display: [{ type: 'clarify', question: `Which agent did you mean by "${name}"?`, options: matches.map((m) => ({ label: m.name, value: m.name })) }],
  };
}

// ---------------------------------------------------------------------------
export const TOOLS = {
  search_policies: {
    description: 'Search policies and applications the user is allowed to see. Use for any list question ("show me pending", "declined this week", "issued but unpaid", "canceled for Agent Mike", "pending more than 14 days", "not updated recently"). Returns rows the app renders as a table.',
    input_schema: {
      type: 'object', additionalProperties: false,
      properties: {
        status_group: { type: 'string', enum: ['pending', 'issued', 'unpaid', 'paid', 'closed_unsuccessful', 'submitted', 'pre_submission'], description: 'pending = submitted/underwriting/requirements/approved-not-issued; issued = issued incl. unpaid and in force; unpaid = Issued Not Paid' },
        statuses: { type: 'array', items: { type: 'string', enum: Object.keys(STATUS) }, description: 'Exact standardized statuses' },
        agent_name: { type: 'string', description: 'Agent name or nickname' },
        carrier_name: { type: 'string' },
        client_name: { type: 'string' },
        policy_number: { type: 'string', description: 'Policy or application number' },
        submitted_range: rangeProp('Application submitted within'),
        status_changed_range: rangeProp('Current status reached within (e.g. "declined this week")'),
        issued_range: rangeProp('Issue date within'),
        custom_from: { type: 'string', description: 'YYYY-MM-DD when a range is custom' },
        custom_to: { type: 'string', description: 'YYYY-MM-DD when a range is custom' },
        pending_more_than_days: { type: 'integer' },
        has_outstanding_requirements: { type: 'boolean' },
        requirement_category: { type: 'string', enum: ['aps', 'medical_records', 'exam', 'labs', 'financial', 'signature', 'initial_premium', 'amendment', 'phone_interview', 'other'] },
        decision_types: { type: 'array', items: { type: 'string', enum: ['declined', 'postponed', 'rated', 'withdrawn', 'closed_incomplete', 'not_taken', 'canceled'] } },
        not_updated_days: { type: 'integer', description: 'Open business with no carrier/CRM update for more than N days' },
        has_discrepancy: { type: 'boolean', description: 'CRM and carrier disagree' },
        payment_status: { type: 'string', enum: ['behind', 'current', 'grace_period', 'past_due', 'lapsed', 'first_not_received', 'first_received', 'unknown'], description: 'Premium payment status as reported by the carrier or a portal check-in. behind = in force but in grace period or past due (lapse / chargeback risk).' },
        sort: { type: 'string', enum: ['status_date', 'submitted', 'client', 'agent', 'premium'] },
      },
    },
    run(user, i) {
      const f = { group: i.status_group, statuses: i.statuses, clientName: i.client_name, policyNumber: i.policy_number, carrierName: i.carrier_name,
        pendingMoreThanDays: i.pending_more_than_days, hasOutstandingRequirements: i.has_outstanding_requirements, requirementCategory: i.requirement_category,
        decisionTypes: i.decision_types, notUpdatedDays: i.not_updated_days, hasDiscrepancy: i.has_discrepancy, paymentStatus: i.payment_status, sort: i.sort, limit: 200 };
      const rng = (r) => (r && r !== 'all' ? { range: r, from: i.custom_from, to: i.custom_to } : undefined);
      f.submittedRange = rng(i.submitted_range); f.statusRange = rng(i.status_changed_range); f.issuedRange = rng(i.issued_range);
      if (i.agent_name) {
        const m = resolveAgents(user, i.agent_name);
        if (m.length === 0) return { model: { total: 0, message: `No agent matching "${i.agent_name}" in your visible book of business.` }, display: [] };
        if (m.length > 1) return clarifyAgents(m, i.agent_name);
        f.agentIds = [m[0].id];
      }
      const res = searchPolicies(user, f);
      const title = describeFilters(i, f.agentIds && resolveAgents(user, i.agent_name)[0]?.name);
      const thr = getSettingInt('pending_alert_days');
      const summary = { // computed over every returned row, not just the ones sent to the model
        with_open_requirements: res.rows.filter((r) => r.openRequirements > 0).length,
        pending_over_threshold: res.rows.filter((r) => r.daysPending > thr).length, threshold_days: thr,
        issued_unpaid: res.rows.filter((r) => r.status === 'ISSUED_NOT_PAID').length,
        crm_mismatch: res.rows.filter((r) => r.openDiscrepancies > 0).length,
        needs_review: res.rows.filter((r) => r.needsReview).length,
      };
      return { model: { total: res.total, showing: Math.min(res.total, 40), summary, rows: forModel(res.rows) }, display: [policyTable(title, res)] };
    },
  },

  get_policy_details: {
    description: 'Full record for one policy/application: status with carrier wording, official carrier decision text, carrier requirements, dates, payments, history, CRM vs carrier discrepancies, and suggested next steps. Use for "why didn\'t X get approved", "what is outstanding on X". Accepts a policy id, policy/application number, or client name. If several match, the app asks the user to choose.',
    input_schema: { type: 'object', additionalProperties: false, required: ['policy_ref'], properties: {
      policy_ref: { type: 'string', description: 'policy_id (POL-…), policy/application number, or client name' },
      status_hint: { type: 'string', enum: ['unsuccessful', 'pending', 'issued', 'any'], description: 'Narrow candidates, e.g. "unsuccessful" for "why didn\'t it go through"' },
    } },
    run(user, i) {
      let matches;
      if (/^POL-/.test(i.policy_ref)) matches = [{ id: i.policy_ref }];
      else {
        const extra = i.status_hint === 'unsuccessful' ? { statuses: [...GROUPS.closed_unsuccessful, 'REQUIREMENTS_NEEDED', 'PENDING_UW', 'ISSUED_NOT_PAID'] }
          : i.status_hint === 'pending' ? { group: 'pending' } : i.status_hint === 'issued' ? { group: 'issued' } : {};
        matches = findPolicies(user, i.policy_ref, extra);
        if (!matches.length && i.status_hint && i.status_hint !== 'any') matches = findPolicies(user, i.policy_ref);
      }
      if (!matches.length) return { model: { found: false, message: `No policy matching "${i.policy_ref}" in your visible records.` }, display: [] };
      if (matches.length > 1) {
        return {
          model: { needs_clarification: true, candidates: matches.slice(0, 10).map((m) => ({ policy_id: m.id, client: m.client, carrier: m.carrier, status: m.statusLabel, agent: m.agent, policy: m.policyNumber || m.applicationNumber })) },
          display: [{ type: 'clarify', question: `${matches.length} records match "${i.policy_ref}". Which one?`,
            options: matches.slice(0, 10).map((m) => ({ label: `${m.client} — ${m.carrier} · ${m.policyNumber || 'App ' + m.applicationNumber} · ${m.statusLabel} (${m.agent})`, value: `Show details for policy ${m.policyNumber || m.applicationNumber}`, policyId: m.id })) }],
        };
      }
      const d = getPolicyDetail(user, matches[0].id);
      if (!d) return { model: { found: false, message: 'Not found or not permitted.' }, display: [] };
      audit({ user, action: 'policy.view', resourceType: 'policy', resourceId: d.id, details: { via: 'ai' } });
      const fieldsForModel = Object.fromEntries(d.fields.map((f) => [f.label, f.state === 'not_provided' ? 'UNAVAILABLE — carrier does not provide this field'
        : f.value == null ? (f.state === 'reported_empty' ? 'none reported by carrier' : 'not recorded') : `${f.value} [${f.source === 'crm' ? 'CRM' : f.source}, ${String(f.asOf || '').slice(0, 10)}]`]));
      return {
        model: {
          policy_id: d.id, client: d.client, agent: d.agent, carrier: d.carrier,
          status: d.status.label, status_basis: d.status.basis, carrier_original_status: d.status.carrierRaw, crm_stage: d.status.crmRaw,
          status_source: d.status.source, status_as_of: d.status.asOf, status_note: d.status.note,
          decision: d.decision?.label || null,
          payment_status: d.payment.key === 'not_applicable' ? null : d.payment.label,
          OFFICIAL_CARRIER_DECISION: d.officialCarrierDecision.length ? d.officialCarrierDecision : 'No decision/reason text available from this carrier source',
          CARRIER_REQUIREMENTS: d.carrierRequirements.map((r) => ({ description: r.description, status: r.status, category: r.categoryLabel, responsible: r.responsible, days_outstanding: r.daysOutstanding, source: r.source })),
          CARRIER_ACTION_NOTES: d.carrierActionNotes,
          SYSTEM_INTERPRETATION_NOT_FROM_CARRIER: d.aiInterpretation,
          SUGGESTED_NEXT_ACTIONS_NOT_FROM_CARRIER: d.suggestedNextActions,
          fields: fieldsForModel,
          open_discrepancies: d.discrepancies.filter((x) => x.status === 'open').map((x) => ({ field: x.field, crm: x.crm_value, carrier: x.carrier_value, kind: x.kind })),
          needs_review: d.needsReview ? d.reviewReason : undefined,
          last_carrier_update: d.lastCarrierUpdate, last_crm_update: d.lastCrmUpdate,
        },
        display: [{ type: 'policy', detail: d }],
      };
    },
  },

  agency_overview: {
    description: 'Headline numbers for the user\'s visible book: submitted, pending, issued, paid/in force, declined, canceled, withdrawn, issued-unpaid, outstanding requirements, stale records, discrepancies. Use for "show me everything going on", "how many policies issued this month".',
    input_schema: { type: 'object', additionalProperties: false, properties: {
      range: rangeProp('Period for period metrics; default this_month'), custom_from: { type: 'string' }, custom_to: { type: 'string' },
      agent_name: { type: 'string' }, carrier_name: { type: 'string' },
    } },
    run(user, i) {
      let agentId, carrierId;
      if (i.agent_name) { const m = resolveAgents(user, i.agent_name); if (m.length > 1) return clarifyAgents(m, i.agent_name); if (!m.length) return { model: { message: 'No such agent in your visible book.' }, display: [] }; agentId = m[0].id; }
      if (i.carrier_name) carrierId = resolveCarrier(i.carrier_name)[0]?.id;
      const o = overview(user, { range: i.range || 'this_month', from: i.custom_from, to: i.custom_to, agentId, carrierId });
      return { model: o, display: [{ type: 'kpis', overview: o, scopeNote: agentId ? `Agent: ${resolveAgents(user, i.agent_name)[0].name}` : null }] };
    },
  },

  production_report: {
    description: 'Production grouped by agent or by carrier: submitted, pending now, issued, issued premium, paid, unpaid now, declined, canceled (+ commissions where the user may see them). Use for "which agents have the most pending business", "production by carrier".',
    input_schema: { type: 'object', additionalProperties: false, required: ['dimension'], properties: {
      dimension: { type: 'string', enum: ['agent', 'carrier'] }, range: rangeProp('Default this_month'), custom_from: { type: 'string' }, custom_to: { type: 'string' },
      sort_by: { type: 'string', enum: ['pending_now', 'issued', 'issued_premium', 'submitted', 'declined', 'unpaid_now'] },
    } },
    run(user, i) {
      const r = productionBy(user, i.dimension, { range: i.range || 'this_month', from: i.custom_from, to: i.custom_to });
      if (i.sort_by) r.rows.sort((a, b) => (b[i.sort_by] || 0) - (a[i.sort_by] || 0));
      const cols = [{ key: 'name', label: i.dimension === 'agent' ? 'Agent' : 'Carrier' }, { key: 'submitted', label: 'Submitted' }, { key: 'pending_now', label: 'Pending now' },
        { key: 'issued', label: 'Issued' }, { key: 'issued_premium', label: 'Issued premium', fmt: 'money' }, { key: 'paid', label: 'Paid / in force' },
        { key: 'unpaid_now', label: 'Issued unpaid (now)' }, { key: 'declined', label: 'Declined' }, { key: 'canceled', label: 'Canceled' }];
      if (r.commissionsAvailable) cols.push({ key: 'commissions', label: 'Commissions', fmt: 'money' });
      return { model: r, display: [{ type: 'table', kind: 'production', title: `Production by ${i.dimension} — ${r.range.label}`, columns: cols, rows: r.rows, total: r.rows.length }] };
    },
  },

  problem_applications: {
    description: 'Unsuccessful or delayed applications with the carrier\'s actual reason, outstanding requirements, suggested next step and latest carrier update date. kind filters: declined, postponed, rated, withdrawn, requirements, aps, medical_records, financial, signature, initial_premium, unpaid, stalled, all.',
    input_schema: { type: 'object', additionalProperties: false, properties: {
      kind: { type: 'string', enum: ['all', 'declined', 'postponed', 'rated', 'withdrawn', 'requirements', 'aps', 'medical_records', 'financial', 'signature', 'initial_premium', 'unpaid', 'stalled'] },
      range: rangeProp('For declined/withdrawn: status reached within'), agent_name: { type: 'string' },
    } },
    run(user, i) {
      let agentId;
      if (i.agent_name) { const m = resolveAgents(user, i.agent_name); if (m.length > 1) return clarifyAgents(m, i.agent_name); if (!m.length) return { model: { message: 'No such agent in your visible book.' }, display: [] }; agentId = m[0].id; }
      const rows = problemApplications(user, { kind: i.kind || 'all', range: i.range && i.range !== 'all' ? i.range : undefined, agentId });
      const counts = {};
      for (const r of rows) for (const k of r.problem) counts[k] = (counts[k] || 0) + 1;
      const recentNote = (!i.kind || i.kind === 'all') && !i.range ? 'declines, withdrawals and not-taken from the last 30 days' : null;
      return {
        model: { total: rows.length, counts, recentNote, rows: rows.slice(0, 40) },
        display: [{ type: 'table', kind: 'problems', title: `Problem applications — ${i.kind || 'all'}`, total: rows.length, rows,
          columns: [{ key: 'client', label: 'Client' }, { key: 'carrier', label: 'Carrier' }, { key: 'agent', label: 'Agent' }, { key: 'applicationDate', label: 'App date' },
            { key: 'status', label: 'Status' }, { key: 'officialCarrierReason', label: 'Carrier\'s reason (official)', fmt: 'official' },
            { key: 'outstandingRequirements', label: 'Outstanding requirements', fmt: 'list' }, { key: 'suggestedNextStep', label: 'Suggested next step', fmt: 'suggested' },
            { key: 'latestCarrierUpdate', label: 'Latest carrier update', fmt: 'date' }] }],
      };
    },
  },

  search_clients: {
    description: 'Find clients by name, phone number, email or policy number (exact match for phone/email).',
    input_schema: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string' } } },
    run(user, i) {
      const rows = searchClients(user, i.query);
      return { model: { total: rows.length, clients: rows }, display: [{ type: 'table', kind: 'clients', title: `Clients matching "${i.query}"`, rows, total: rows.length,
        columns: [{ key: 'name', label: 'Client' }, { key: 'agent', label: 'Agent' }, { key: 'state', label: 'State' }, { key: 'policies', label: 'Policies' }] }] };
    },
  },

  list_discrepancies: {
    description: 'Open conflicts between CRM and carrier data, awaiting human review.',
    input_schema: { type: 'object', additionalProperties: false, properties: {} },
    run(user) {
      const rows = listDiscrepancies(user).map((d) => ({ ...d, field: RECONCILED_FIELDS[d.field] || d.field, crm_value: describeDiscrepancyValue(d.field, d.crm_value), carrier_value: describeDiscrepancyValue(d.field, d.carrier_value), id: d.policy_id }));
      return { model: { total: rows.length, rows: rows.slice(0, 40).map(({ client, field, kind, crm_value, carrier_value, carrier_source, policy_id }) => ({ client, field, kind, crm_value, carrier_value, carrier_source, policy_id })) },
        display: [{ type: 'table', kind: 'discrepancies', title: 'CRM vs carrier discrepancies (open)', rows, total: rows.length,
          columns: [{ key: 'client', label: 'Client' }, { key: 'carrier', label: 'Carrier' }, { key: 'agent', label: 'Agent' }, { key: 'field', label: 'Field' },
            { key: 'kind', label: 'Type' }, { key: 'crm_value', label: 'CRM says' }, { key: 'carrier_value', label: 'Carrier says' }, { key: 'carrier_source', label: 'Carrier source' }] }] };
    },
  },

  propose_crm_update: {
    description: 'Prepare an update that copies verified carrier values into the CRM for one policy (status stage, policy number, issue/effective date). This does NOT write anything: it creates a pending action the user must confirm in the app. Never say the CRM was updated.',
    input_schema: { type: 'object', additionalProperties: false, required: ['policy_id'], properties: {
      policy_id: { type: 'string' }, fields: { type: 'array', items: { type: 'string', enum: ['status', 'policyNumber', 'issueDate', 'effectiveDate'] }, description: 'Default: every field with an open discrepancy' },
    } },
    run(user, i) {
      if (!can(user, 'crm.write')) return { model: { error: 'User lacks permission to update the CRM. Suggest they ask a CSR or manager.' }, display: [] };
      const d = getPolicyDetail(user, i.policy_id);
      if (!d) return { model: { error: 'Policy not found or not permitted.' }, display: [] };
      const open = d.discrepancies.filter((x) => x.status === 'open' && (!i.fields || i.fields.includes(x.field)));
      if (!open.length) return { model: { message: 'No open CRM/carrier differences for that policy — nothing to update.' }, display: [] };
      if (open.some((x) => x.carrier_value === 'UNMAPPED')) return { model: { error: 'Carrier status is unmapped; a human must review before any CRM update.' }, display: [] };
      const changes = {};
      const lines = [];
      for (const x of open) {
        if (x.field === 'status') { changes.stage = crmStageFor(x.carrier_value); lines.push(`CRM stage: "${d.status.crmRaw}" → "${changes.stage}"`); }
        else { changes[x.field] = x.carrier_value; lines.push(`${RECONCILED_FIELDS[x.field]}: "${x.crm_value ?? '—'}" → "${x.carrier_value}"`); }
      }
      changes.carrierStatus = d.carrierSnapshot.statusRaw;
      changes.lastCarrierUpdate = d.carrierSnapshot.asOf;
      const id = `ACT-${crypto.randomBytes(6).toString('hex')}`;
      const summary = `Update CRM record for ${d.client} (${d.carrier} ${d.fields.find((f) => f.key === 'policy_number')?.value || ''}) from ${d.carrierSnapshot.source}: ${lines.join('; ')}`;
      run('INSERT INTO pending_actions(id,user_id,kind,policy_id,payload_json,summary) VALUES(?,?,?,?,?,?)',
        [id, user.id, 'crm_update', d.id, JSON.stringify({ changes, source: d.carrierSnapshot.source, discrepancyIds: open.map((x) => x.id), conflicts: open.filter((x) => x.kind === 'conflict').length }), summary]);
      audit({ user, action: 'crm.update_proposed', resourceType: 'policy', resourceId: d.id, details: { actionId: id, changes } });
      return { model: { pending_action_id: id, status: 'awaiting_user_confirmation', summary, note: 'Nothing has been written. The user must click Confirm.' },
        display: [{ type: 'action', action: { id, summary, lines, conflicts: open.filter((x) => x.kind === 'conflict').length, policyId: d.id } }] };
    },
  },
};

function describeFilters(i, agentName) {
  const parts = [];
  if (i.status_group) parts.push({ pending: 'Pending', issued: 'Issued', unpaid: 'Issued not paid', paid: 'Paid / in force', closed_unsuccessful: 'Declined / withdrawn / canceled / not taken', submitted: 'Submitted', pre_submission: 'Leads & started apps' }[i.status_group]);
  if (i.statuses?.length) parts.push(i.statuses.map((s) => STATUS_LABEL[s]).join(' / '));
  if (i.decision_types?.length) parts.push(`(${i.decision_types.join(', ')})`);
  if (i.payment_status) parts.push({ behind: 'Premium behind (grace period or past due)', current: 'Premium current', grace_period: 'Premium in grace period', past_due: 'Premium past due', lapsed: 'Lapsed for non-payment', first_not_received: 'First premium not received', first_received: 'First premium received', unknown: 'Payment status not reported' }[i.payment_status]);
  if (!parts.length) parts.push('Policies');
  if (agentName) parts.push(`for ${agentName}`);
  if (i.carrier_name) parts.push(`at ${i.carrier_name}`);
  if (i.client_name) parts.push(`client "${i.client_name}"`);
  const rl = (r) => resolveDateRange(r, i.custom_from, i.custom_to).label.toLowerCase();
  if (i.status_changed_range && i.status_changed_range !== 'all') parts.push(`— status reached ${rl(i.status_changed_range)}`);
  if (i.submitted_range && i.submitted_range !== 'all') parts.push(`— submitted ${rl(i.submitted_range)}`);
  if (i.issued_range && i.issued_range !== 'all') parts.push(`— issued ${rl(i.issued_range)}`);
  if (i.pending_more_than_days != null) parts.push(`— pending > ${i.pending_more_than_days} days`);
  if (i.has_outstanding_requirements) parts.push('— with outstanding requirements');
  if (i.requirement_category) parts.push(`— outstanding ${i.requirement_category.replace('_', ' ')}`);
  if (i.not_updated_days != null) parts.push(`— no update in > ${i.not_updated_days} days`);
  if (i.has_discrepancy) parts.push('— CRM/carrier mismatch');
  return parts.join(' ');
}

export function runTool(user, name, input) {
  const t = TOOLS[name];
  if (!t) return { model: { error: `Unknown tool ${name}` }, display: [] };
  try {
    return t.run(user, input || {});
  } catch (e) {
    return { model: { error: e.message }, display: [], error: e.message };
  }
}

export const toolDefinitions = () => Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, input_schema: t.input_schema }));

export { STATUS };
