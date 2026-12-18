// Deterministic question engine. Used when no AI provider is approved/configured
// (and as a fallback if the provider is unavailable). It maps plain-English
// questions onto the same scoped tools the AI uses, keeps follow-up context,
// and composes answers only from tool results.
import { runTool, resolveAgents, resolveCarrier } from './tools.js';
import { getSettingInt } from '../db/index.js';
import { STATUS_LABEL } from '../normalization/statuses.js';

const has = (t, re) => re.test(t);

function dateRange(t) {
  if (/\btoday\b/.test(t)) return { range: 'today' };
  if (/\bthis week\b|\bthe week\b/.test(t)) return { range: 'this_week' };
  if (/\blast week\b/.test(t)) {
    const now = new Date(); const day = (now.getDay() + 6) % 7;
    const end = new Date(now); end.setDate(now.getDate() - day - 1);
    const start = new Date(end); start.setDate(end.getDate() - 6);
    const f = (d) => d.toISOString().slice(0, 10);
    return { range: 'custom', from: f(start), to: f(end) };
  }
  const nd = t.match(/\b(?:past|last)\s+(\d{1,3})\s+days?\b/);
  if (nd) { const s = new Date(); s.setDate(s.getDate() - Number(nd[1]) + 1); return { range: 'custom', from: s.toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10) }; }
  if (/\bthis month\b/.test(t)) return { range: 'this_month' };
  if (/\blast month\b/.test(t)) return { range: 'last_month' };
  if (/\bthis year\b|\bytd\b|year to date/.test(t)) return { range: 'this_year' };
  return null;
}

const STOP = new Set(['why', 'what', 'whats', "what's", 'show', 'which', 'how', 'did', 'didnt', "didn't", 'does', 'is', 'was', 'the', 'my', 'me', 'i', 'agent', 'agents',
  'crm', 'aps', 'please', 'can', 'could', 'tell', 'give', 'list', 'find', 'policy', 'application', 'app', 'status', 'details', 'detail', 'for', 'on', 'of', 'about', 'get', 'go',
  'through', 'approved', 'declined', 'issued', 'pending', 'paid', 'canceled', 'cancelled', 'withdrawn', 'and', 'or', 'a', 'an', 'to', 'all', 'with', 'do', 'have', 'has',
  'it', 'this', 'that', 'were', 'are', 'any', 'still', 'happened', 'requirements', 'outstanding', 'up', 'not', 'missing', 'need', 'needs', 'in', 'what\'s']);

function candidateNames(text, user) {
  const out = [];
  // Possessives / capitalized runs: "John's", "Maria Lopez", "lopez"
  const poss = [...text.matchAll(/\b([A-Z][a-z-]+(?:\s+[A-Z][a-z-]+)?)(?:'s\b|(?<=s)'(?=\s|$))/g)].map((m) => m[1]);
  const lowerPoss = [...text.matchAll(/\b([a-z][a-z-]+)'s\s+(?:application|app|policy|case|file)/g)].map((m) => m[1]);
  out.push(...poss, ...lowerPoss);
  const caps = text.match(/\b[A-Z][a-z'-]+(?:\s+[A-Z][a-z'-]+)*/g) || [];
  for (const c of caps) {
    const words = c.split(/\s+/).filter((w) => !STOP.has(w.toLowerCase().replace(/'s$/, '')));
    if (words.length) out.push(words.join(' ').replace(/'s?$/, ''));
  }
  const fw = text.match(/\b(?:for|on|about|client)\s+([a-z][a-z'-]+(?:\s+[a-z][a-z'-]+)?)\s*\??$/i);
  if (fw) out.push(fw[1].replace(/'s$/, ''));
  const uniq = [...new Set(out.map((s) => s.trim()).filter((s) => s && !STOP.has(s.toLowerCase())))];
  // Drop agent and carrier names: they are handled as filters.
  return uniq.filter((n) => !resolveAgents(user, n).length && !resolveCarrier(n).length);
}

function findAgent(text, user) {
  const m = text.match(/\bagent\s+([A-Za-z][a-z'-]+(?:\s+[A-Z][a-z'-]+)?)/i) || text.match(/\bfor\s+([A-Z][a-z'-]+(?:\s+[A-Z][a-z'-]+)?)/) ||
    text.match(/\b([A-Z][a-z'-]+)'s\s+(?:pending|business|book|policies|applications|production|issued|declined|canceled|cancelled)/);
  if (!m) return null;
  const name = m[1].replace(/'s$/, '');
  const r = resolveAgents(user, name);
  if (r.length) return name;
  if (/\bagent\s+/i.test(m[0])) {
    // "agent Mike Smith" -> try first word
    const first = name.split(/\s+/)[0];
    if (resolveAgents(user, first).length) return first;
    return name; // keep: tool reports "no agent matching" rather than silently ignoring it
  }
  return null;
}
function findCarrier(text) {
  for (const w of text.split(/[^A-Za-z]+/)) if (w.length >= 3 && resolveCarrier(w).length === 1 && !STOP.has(w.toLowerCase())) return resolveCarrier(w)[0].name;
  return null;
}

const ORD = { first: 0, '1st': 0, second: 1, '2nd': 1, third: 2, '3rd': 2, fourth: 3, fifth: 4, last: -1 };

export function plan(textRaw, ctx, user) {
  const text = textRaw.trim();
  const t = text.toLowerCase().replace(/[’]/g, "'");
  const calls = [];

  // 1) Write intent: always a proposal awaiting confirmation.
  if (has(t, /\b(update|sync|fix|correct|push)\b.*\bcrm\b|\bcrm\b.*\b(update|sync|fix)\b/)) {
    const pid = ctx.lastPolicyId || (ctx.lastRows?.length === 1 ? ctx.lastRows[0] : null);
    if (!pid) return { calls: [], text: 'Which policy should I update in the CRM? Open a policy (or ask about one) first, then ask me to update the CRM.' };
    return { calls: [['propose_crm_update', { policy_id: pid }]] };
  }

  // 2) Row references from the previous table: "the first one", "#3", "details on the second"
  const ordM = t.match(/^(?:show(?: me)?|open|details?(?: on| for)?|tell me (?:more )?about|what about|and)?\s*(?:the\s+)?(first|second|third|fourth|fifth|last|1st|2nd|3rd)(?:\s+(?:one|row|policy|result|client))?\s*\??$/)
    || t.match(/^#?(\d{1,2})$/) || t.match(/\b(?:row|number|#)\s*(\d{1,2})\b/);
  if (ordM && ctx.lastRows?.length) {
    let idx = ORD[ordM[1]] ?? Number(ordM[1]) - 1;
    if (idx === -1) idx = ctx.lastRows.length - 1;
    if (ctx.lastRows[idx]) return { calls: [['get_policy_details', { policy_ref: ctx.lastRows[idx] }]] };
  }

  // 3) Explicit policy / application number
  const num = text.match(/\b(?:policy|application|app|#)\s*(?:number\s*)?#?\s*([A-Z]{0,4}-?\d[\dA-Z-]{3,})\b/i) || text.match(/\b([A-Z]{2,4}-?\d{5,})\b/);
  if (num) return { calls: [['get_policy_details', { policy_ref: num[1] }]] };

  const dr = dateRange(t);
  const agent = /\b(my|i)\b/.test(t) && user.role === 'agent' ? null : findAgent(text, user);
  const carrier = findCarrier(text);

  // 4) Whole-agency overview
  if (has(t, /everything|going on|overview|summary|snapshot|big picture|how('s| is) (the |my )?(agency|business|book)|state of (the |my )?(agency|book)/)) {
    const r = dr || { range: 'this_month' };
    calls.push(['agency_overview', { range: r.range, custom_from: r.from, custom_to: r.to, agent_name: agent || undefined, carrier_name: carrier || undefined }]);
    if (!agent && user.role !== 'agent') calls.push(['production_report', { dimension: 'agent', range: r.range, custom_from: r.from, custom_to: r.to, sort_by: 'pending_now' }]);
    calls.push(['problem_applications', { kind: 'all', agent_name: agent || undefined }]);
    return { calls, compose: 'overview' };
  }

  // 5) Agent / carrier rankings
  if (has(t, /\bagents?\b.*\b(most|top|least|rank|leader|best|ranking)\b|\b(most|top)\b.*\bagents?\b|production by agent|by agent/)) {
    const sort = has(t, /pending/) ? 'pending_now' : has(t, /declin/) ? 'declined' : has(t, /unpaid|not paid/) ? 'unpaid_now' : has(t, /submit/) ? 'submitted' : has(t, /premium/) ? 'issued_premium' : 'issued';
    const r = dr || (sort === 'pending_now' || sort === 'unpaid_now' ? { range: 'all' } : { range: 'this_month' });
    return { calls: [['production_report', { dimension: 'agent', range: r.range, custom_from: r.from, custom_to: r.to, sort_by: sort }]], compose: 'ranking', sort };
  }
  if (has(t, /by carrier|carrier production|production .*carrier|which carriers?/)) {
    const r = dr || { range: 'this_month' };
    return { calls: [['production_report', { dimension: 'carrier', range: r.range, custom_from: r.from, custom_to: r.to }]] };
  }

  // 6) Discrepancies / clients
  if (has(t, /discrepanc|mismatch|conflict|(don't|do not|doesn't) match|out of sync/)) return { calls: [['list_discrepancies', {}]] };
  const email = text.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
  const phone = text.match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/);
  if (email || (phone && has(t, /phone|call|number|client|find|search|who/))) return { calls: [['search_clients', { query: (email || phone)[0] }]] };
  if (has(t, /\b(find|search|look up|lookup)\b.*\bclient/)) {
    const n = candidateNames(text, user)[0];
    if (n) return { calls: [['search_clients', { query: n }]] };
  }

  // 7) "Why" questions about a specific client
  if (has(t, /\bwhy\b|what happened|go through|not approved|get approved|holding up|held up|what('s| is) (outstanding|missing|needed) (on|for)|status (of|on|for)\b|(is|has) .* (paid|current|behind)\b/)) {
    const names = candidateNames(text, user);
    if (names.length) return { calls: [['get_policy_details', { policy_ref: names[0], status_hint: has(t, /why|go through|not approved|get approved|declin/) ? 'unsuccessful' : 'any' }]] };
    // "why was it declined?" refers to the record we just discussed; "why was my application declined?" does not.
    if (ctx.lastPolicyId && has(t, /\b(it|this|that|this one|that one|his|her|their|them)\b/)) return { calls: [['get_policy_details', { policy_ref: ctx.lastPolicyId }]] };
    if (has(t, /declin|go through|not approved|get approved/)) return { calls: [['problem_applications', { kind: 'declined', range: dr?.range, agent_name: agent || undefined }]] };
  }

  // 8) Attention / follow-up lists
  if (has(t, /need(s)? (my )?attention|need(s)? follow.?up|follow.?ups?|problem|at risk|stuck/)) {
    return { calls: [['problem_applications', { kind: 'all', agent_name: agent || undefined }]] };
  }

  // 9) Filtered policy lists (incl. counts and follow-ups)
  const i = {};
  const date = (key) => { if (dr) { i[key] = dr.range; if (dr.range === 'custom') { i.custom_from = dr.from; i.custom_to = dr.to; } } };
  let statusWord = true;
  if (has(t, /past.?due|grace period|behind on (their |the )?(premium|payment)|late (premium|payment)|missed (a |their )?(premium|payment|draft)|chargeback|lapse risk|at risk of laps/)) { i.payment_status = has(t, /grace/) && !has(t, /past.?due|behind/) ? 'grace_period' : 'behind'; }
  else if (has(t, /(issued|approved).*(not|n't|never|yet to)\s*(been\s*)?paid|unpaid|first (premium|payment)|still need to (make|pay)|haven't paid|not paid|awaiting (first )?payment/)) { i.status_group = 'unpaid'; date('issued_range'); }
  else if (has(t, /\bpaid\b|in.?force|placed/)) { i.status_group = 'paid'; date('status_changed_range'); }
  else if (has(t, /\bissued\b/)) { i.status_group = 'issued'; date('issued_range'); }
  else if (has(t, /postpon/)) { i.statuses = ['DECLINED']; i.decision_types = ['postponed']; date('status_changed_range'); }
  else if (has(t, /declin|turned down|rejected/)) { i.statuses = ['DECLINED']; date('status_changed_range'); }
  else if (has(t, /cancel+ed|cancel+ations?|lapse/)) { i.statuses = ['CANCELED']; date('status_changed_range'); }
  else if (has(t, /not taken|\bnto\b/)) { i.statuses = ['NOT_TAKEN']; date('status_changed_range'); }
  else if (has(t, /withdr[ae]wn|withdrawal/)) { i.statuses = ['WITHDRAWN']; date('status_changed_range'); }
  else if (has(t, /\brated\b|table rat|substandard/)) { i.decision_types = ['rated']; i.status_group = 'pending'; }
  else if (has(t, /\bapproved\b/)) { i.statuses = ['APPROVED']; date('status_changed_range'); }
  else if (has(t, /\bsubmitted\b|new business|written/)) { i.status_group = 'submitted'; date('submitted_range'); }
  else if (has(t, /pending|in underwriting|open (business|apps|applications)/)) { i.status_group = 'pending'; date('submitted_range'); }
  else statusWord = false;

  const reqCat = has(t, /\baps\b|physician/) ? 'aps' : has(t, /medical records?/) ? 'medical_records' : has(t, /signature|unsigned|sign/) ? 'signature'
    : has(t, /financial|income|tax/) ? 'financial' : has(t, /initial premium|premium due|cwa/) ? 'initial_premium' : null;
  if (reqCat) { i.requirement_category = reqCat; i.status_group ||= reqCat === 'initial_premium' ? undefined : 'pending'; statusWord = true; }
  else if (has(t, /requirement|missing (doc|document|item|info)|outstanding/)) { i.has_outstanding_requirements = true; i.status_group ||= 'pending'; statusWord = true; }
  const pm = t.match(/(?:more than|over|longer than|>\s*|at least)\s*(\d{1,3})\s*days?/);
  if (pm && (has(t, /pending|open|waiting|stuck/) || i.status_group === 'pending')) { i.pending_more_than_days = Number(pm[1]); delete i.status_group; delete i.submitted_range; statusWord = true; }
  if (has(t, /not (been )?updated|no update|stale|haven't (been )?updated|hasn't (been )?updated|not heard/)) {
    i.not_updated_days = pm ? Number(pm[1]) : getSettingInt('stale_record_days'); delete i.pending_more_than_days; statusWord = true;
  }
  if (agent) i.agent_name = agent;
  if (carrier) i.carrier_name = carrier;

  const followUp = /^(what about|how about|and|also|only|just|now|same|ok|okay)\b/.test(t) || (!statusWord && (agent || carrier || dr));
  if (followUp && ctx.lastTool === 'search_policies' && ctx.lastInput) {
    const merged = { ...ctx.lastInput };
    if (statusWord) { for (const k of ['payment_status', 'status_group', 'statuses', 'decision_types', 'requirement_category', 'has_outstanding_requirements', 'pending_more_than_days', 'not_updated_days', 'issued_range', 'status_changed_range', 'submitted_range']) delete merged[k]; }
    Object.assign(merged, i);
    if (dr && !statusWord) {
      const key = merged.issued_range !== undefined || merged.status_group === 'issued' || merged.status_group === 'unpaid' ? 'issued_range'
        : merged.status_group === 'pending' || merged.status_group === 'submitted' ? 'submitted_range' : 'status_changed_range';
      merged[key] = dr.range; if (dr.range === 'custom') { merged.custom_from = dr.from; merged.custom_to = dr.to; }
    }
    return { calls: [['search_policies', merged]], compose: has(t, /how many|count|number of/) ? 'count' : null };
  }
  if (followUp && ctx.lastTool === 'agency_overview' && (agent || carrier || dr)) {
    return { calls: [['agency_overview', { ...ctx.lastInput, ...(dr ? { range: dr.range, custom_from: dr.from, custom_to: dr.to } : {}), agent_name: agent || ctx.lastInput.agent_name, carrier_name: carrier || ctx.lastInput.carrier_name }]] };
  }
  if (statusWord || agent || carrier) {
    return { calls: [['search_policies', i]], compose: has(t, /how many|count|number of/) ? 'count' : null };
  }
  if (has(t, /how many/)) {
    return { calls: [['agency_overview', { range: dr?.range || 'this_month', custom_from: dr?.from, custom_to: dr?.to }]] };
  }
  // A bare name: treat as a lookup.
  const names = candidateNames(text, user);
  if (names.length && text.split(/\s+/).length <= 4) return { calls: [['get_policy_details', { policy_ref: names[0] }]] };

  return { calls: [], text: HELP };
}

const HELP = `I can answer questions about policies, applications and agents from the CRM and connected carriers. Try:
• "Show me everything that's going on in my agency"
• "Which applications are missing underwriting requirements?"
• "Why didn't [client name]'s application get approved?"
• "Which policies have been issued but haven't been paid?"
• "Show me all canceled policies for Agent [name]"
• "Show me all policies that have been pending for more than 14 days"
• "Which agents have the most pending business?"`;

const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;

/** Compose the user-facing text from tool outputs (never from anything else). */
export function compose(p, results, user) {
  const lines = [];
  for (const { name, input, out } of results) {
    const m = out.model;
    if (out.error) { lines.push(`I couldn't complete that lookup: ${out.error}`); continue; }
    if (m.needs_clarification) { lines.push(m.candidates ? 'More than one record matches — please pick one below.' : `${m.message}. Please pick one below.`); continue; }
    switch (name) {
      case 'search_policies': {
        if (m.message) { lines.push(m.message); break; }
        const title = out.display[0]?.title || 'Matching policies';
        const lc = title.charAt(0).toLowerCase() + title.slice(1);
        if (p.compose === 'count') lines.push(`**${m.total}** — ${lc}.`);
        else lines.push(m.total ? `Found **${m.total}** — ${lc}.${m.total > 200 ? ' Showing the first 200.' : ''}` : `No records match: ${lc}.`);
        if (m.total && m.summary) {
          const s = m.summary;
          const bits = [];
          if (s.with_open_requirements) bits.push(`${s.with_open_requirements} with an outstanding carrier requirement`);
          if (s.pending_over_threshold && !p.calls?.[0]?.[1]?.pending_more_than_days) bits.push(`${s.pending_over_threshold} pending more than ${s.threshold_days} days`);
          if (s.issued_unpaid && p.calls?.[0]?.[1]?.status_group !== 'unpaid') bits.push(`${s.issued_unpaid} issued but unpaid`);
          if (s.crm_mismatch) bits.push(`${s.crm_mismatch} where the CRM disagrees with the carrier`);
          if (s.needs_review) bits.push(`${s.needs_review} flagged for human review`);
          if (bits.length) lines.push(`Of these: ${bits.join('; ')}.`);
          lines.push('_Status comes from the carrier where an integration is connected, otherwise from the CRM — see the Source column. Click a row to open the record._');
        }
        break;
      }
      case 'get_policy_details': {
        if (m.found === false) { lines.push(m.message); break; }
        lines.push(`**${m.client}** — ${m.carrier}, agent ${m.agent}. Current status: **${m.status}**${m.decision && !m.status.includes(m.decision) ? ` — ${m.decision}` : ''}${m.carrier_original_status ? ` (carrier wording: "${m.carrier_original_status}")` : ''}, per ${sourceText(m.status_source, m.carrier)}, as of ${String(m.status_as_of || '').slice(0, 10)}.`);
        if (m.status_note) lines.push(m.status_note);
        if (m.payment_status) lines.push(`**Payment status:** ${m.payment_status}${/Not reported/.test(m.payment_status) ? ' — the carrier source has not given payment information; check the carrier portal.' : ''}.`);
        if (Array.isArray(m.OFFICIAL_CARRIER_DECISION)) lines.push(`**Official carrier decision:** ${m.OFFICIAL_CARRIER_DECISION.map((x) => `"${x.text}"`).join(' ')}`);
        else if (['Declined', 'Withdrawn', 'Canceled', 'Not Taken'].includes(m.status)) lines.push('**Official carrier decision:** the carrier source does not provide a reason. Request the decision letter from the carrier — I won\'t guess.');
        const out = m.CARRIER_REQUIREMENTS.filter((r) => r.status === 'outstanding');
        if (out.length) lines.push(`**Outstanding carrier requirements (${out.length}):** ${out.map((r) => r.description + (r.days_outstanding != null ? ` — ${r.days_outstanding} days` : '')).join('; ')}`);
        if (m.SUGGESTED_NEXT_ACTIONS_NOT_FROM_CARRIER.length) lines.push(`**Suggested next step (system suggestion):** ${m.SUGGESTED_NEXT_ACTIONS_NOT_FROM_CARRIER[0]}`);
        if (m.open_discrepancies.length) lines.push(`⚠ The CRM disagrees with the carrier on ${m.open_discrepancies.map((d) => d.field).join(', ')}. Ask me to "update the CRM" to prepare a correction for your confirmation.`);
        if (m.needs_review) lines.push(`⚠ Flagged for human review: ${m.needs_review}`);
        break;
      }
      case 'agency_overview': {
        const o = m;
        if (o.message) { lines.push(o.message); break; }
        lines.push(`**${o.range.label}:** ${o.submitted} applications submitted, ${o.issued} policies issued (${money(o.issuedPremium)} annual premium), ${o.paid} became paid / in force, ${o.declined} declined, ${o.canceled} canceled, ${o.withdrawn} withdrawn or not taken.`);
        lines.push(`**Right now:** ${o.pendingNow} pending — ${o.outstandingRequirementsNow} with outstanding requirements and ${o.pendingOverThresholdNow} pending more than ${o.thresholds.pendingDays} days. ${o.issuedUnpaidNow} issued but unpaid${o.issuedPaymentUnknownNow ? `, ${o.issuedPaymentUnknownNow} issued where the carrier doesn't report payment` : ''}${o.premiumBehindNow ? `, ${o.premiumBehindNow} in force with the premium behind (grace period or past due)` : ''}. ${o.awaitingFollowUpNow} open records with no update in ${o.thresholds.staleDays}+ days. ${o.discrepanciesNow} CRM/carrier discrepancies, ${o.needsReviewNow} ${o.needsReviewNow === 1 ? "record" : "records"} needing human review.`);
        break;
      }
      case 'production_report': {
        const rows = m.rows;
        if (!rows.length) { lines.push('No production in that period.'); break; }
        if (p.compose === 'ranking') {
          const k = p.sort;
          const label = { pending_now: 'pending business', issued: 'issued policies', issued_premium: 'issued premium', declined: 'declines', unpaid_now: 'issued-unpaid policies', submitted: 'submissions' }[k];
          const top = rows.slice(0, 3).map((r) => `${r.name} (${k === 'issued_premium' ? money(r[k]) : r[k]})`).join(', ');
          lines.push(`Most ${label}${k === 'pending_now' || k === 'unpaid_now' ? ' right now' : ` — ${m.range.label.toLowerCase()}`}: ${top}.`);
        } else lines.push(`Production by ${m.dimension}, ${m.range.label.toLowerCase()}.`);
        break;
      }
      case 'problem_applications': {
        if (m.message) { lines.push(m.message); break; }
        if (!m.total) { lines.push('No problem applications right now.'); break; }
        const count = (k) => m.counts[k] || 0;
        const bits = [['declined', 'declined'], ['postponed', 'postponed'], ['requirements', 'waiting on requirements'], ['stalled', `pending over ${getSettingInt('pending_alert_days')} days`], ['unpaid', 'issued but unpaid'], ['rated', 'approved with a rating'], ['withdrawn', 'withdrawn / not taken']]
          .map(([k, l]) => [count(k), l]).filter(([n]) => n).map(([n, l]) => `${n} ${l}`);
        if (m.total === 1) {
          const x = m.rows[0];
          lines.push(`**${x.client}** (${x.carrier}, ${x.status}). ${x.officialCarrierReason ? `**Official carrier reason:** "${x.officialCarrierReason}"` : 'The carrier source does not provide a reason — request the decision letter.'}${x.outstandingRequirements.length ? ` **Outstanding:** ${x.outstandingRequirements.join('; ')}.` : ''}${x.suggestedNextStep ? ` **Suggested next step:** ${x.suggestedNextStep}` : ''}`);
          break;
        }
        lines.push(`**${m.total} applications need attention:** ${bits.join(', ')}${m.recentNote ? ` (${m.recentNote})` : ''}. Reasons shown are the carrier's own text where the carrier provides one.`);
        break;
      }
      case 'search_clients': lines.push(m.total ? `${m.total} client(s) found.` : 'No matching client in your visible records.'); break;
      case 'list_discrepancies': lines.push(m.total ? `${m.total} open CRM/carrier discrepancies. Nothing is overwritten automatically — open a record to review and confirm a correction.` : 'No open discrepancies.'); break;
      case 'propose_crm_update':
        if (m.error || m.message) lines.push(m.error || m.message);
        else lines.push(`I've prepared this CRM update but **nothing has been written yet**. Review and click **Confirm** to apply it; the change will be verified by reading the CRM record back.`);
        break;
      default: break;
    }
  }
  return lines.join('\n\n');
}

export { STATUS_LABEL };

/** "carrier:AFL portal — entered by Carlos Diaz" → "the Aflac portal check-in by Carlos Diaz". */
function sourceText(src, carrierName) {
  if (!src || src === 'crm') return 'the CRM';
  const m = /^carrier:[A-Z0-9]+ portal — entered by (.+)$/.exec(src);
  if (m) return `the ${carrierName} portal check-in by ${m[1]}`;
  return src.replace(/^carrier:[A-Z0-9]+/, carrierName);
}
