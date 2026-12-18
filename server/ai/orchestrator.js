// AI orchestration layer.
//  - "claude" engine: Claude (Messages API, manual tool-use loop) answering only
//    from the scoped tools. Used only when the provider has been approved
//    (AI_PROVIDER_APPROVED=true) and credentials are configured.
//  - "rules" engine: deterministic parser over the same tools.
// Either way, tables/policy cards shown to the user come straight from tool
// results, and write actions only ever become pending actions a human confirms.
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { get, run, nowIso, getSettingInt } from '../db/index.js';
import { config } from '../config.js';
import { audit } from '../audit/audit.js';
import { describeAccess } from '../auth/rbac.js';
import { runTool, toolDefinitions } from './tools.js';
import { plan, compose } from './rulesEngine.js';
import { updateCrmFields } from '../crm/crmService.js';

let client = null;
export function claudeAvailable() {
  // Credentials are resolved by the SDK (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an
  // `ant auth login` profile). If none works, the call fails and the rules engine answers.
  return config.ai.providerApproved;
}
function anthropic() { return (client ||= new Anthropic()); }

const SYSTEM_PROMPT = `You are the AI customer-service and operations assistant for a life insurance agency. You help agency owners, managers, agents and CSRs understand the status of applications and policies using the agency CRM and connected insurance carriers.

How you work:
- Answer only from the tools. They are already restricted to what the signed-in user may see. If a tool returns nothing, say so; never fill gaps from general knowledge.
- The app renders every tool result (tables, policy cards, KPI tiles) directly under your reply. Do not re-type tables or long lists; give a short, actionable summary (2-6 sentences or a few bullets) that points out what matters and what to do next.
- Accuracy over speed. Never invent a policy status, decline reason, requirement, date or number.
- Keep four kinds of statement clearly apart and label them in your wording:
  1. Official carrier decision (OFFICIAL_CARRIER_DECISION text, quoted as given).
  2. Carrier-provided outstanding requirement (CARRIER_REQUIREMENTS / CARRIER_ACTION_NOTES).
  3. Interpretation (SYSTEM_INTERPRETATION_NOT_FROM_CARRIER or your own plain-English reading) — say it is an interpretation, not the carrier's words.
  4. Suggested next action (SUGGESTED_NEXT_ACTIONS_NOT_FROM_CARRIER or your own) — say it is a suggestion.
- You never make or predict underwriting decisions, and never present an inference as a carrier decision.
- "Unavailable" (the carrier does not provide a field) is not the same as "no" or "none". Say which it is.
- Issued is not paid, and paid is not the same as in force. Use the standardized status exactly as returned and mention the carrier's original wording when it matters.
- Cite the source (carrier integration or CRM) and the as-of date for important facts.
- When several clients/policies/agents match, ask which one (the tool returns candidates; the app shows them as buttons).
- When CRM and carrier disagree, flag it for review. To change the CRM, call propose_crm_update: it only prepares a change the user must confirm. Never say the CRM has been updated; only the app can confirm that after the user clicks Confirm and the write is verified.
- Use follow-up context: "his", "that one", "what about last month" refer to the previous question.
- Commission figures appear only if the tools return them.`;

function loadConversation(user, conversationId) {
  if (conversationId) {
    const c = get('SELECT * FROM conversations WHERE id = ? AND user_id = ?', [conversationId, user.id]);
    if (c) return c;
  }
  const id = `CNV-${crypto.randomBytes(8).toString('hex')}`;
  run('INSERT INTO conversations(id,user_id,engine) VALUES(?,?,?)', [id, user.id, claudeAvailable() ? 'claude' : 'rules']);
  return get('SELECT * FROM conversations WHERE id = ?', [id]);
}

function saveConversation(c, patch) {
  run('UPDATE conversations SET messages_json=?, context_json=?, transcript_json=?, updated_at=? WHERE id=?', [
    patch.messages_json ?? c.messages_json, patch.context_json ?? c.context_json, patch.transcript_json ?? c.transcript_json, nowIso(), c.id]);
}

function updateContext(ctx, name, input, out) {
  if (out.model?.needs_clarification) return ctx;
  if (name === 'get_policy_details' && out.model?.policy_id) { ctx.lastPolicyId = out.model.policy_id; }
  if (['search_policies', 'agency_overview'].includes(name)) { ctx.lastTool = name; ctx.lastInput = input; }
  const tbl = out.display?.find((d) => d.type === 'table' && ['policies', 'problems', 'discrepancies'].includes(d.kind));
  if (tbl) { ctx.lastRows = tbl.rows.slice(0, 50).map((r) => r.id); if (tbl.rows.length === 1) ctx.lastPolicyId = tbl.rows[0].id; }
  return ctx;
}

async function rulesTurn(user, conv, message) {
  const ctx = JSON.parse(conv.context_json || '{}');
  const p = plan(message, ctx, user);
  const results = [];
  for (const [name, input] of p.calls) {
    const out = runTool(user, name, input);
    results.push({ name, input, out });
    updateContext(ctx, name, input, out);
  }
  const text = p.text || compose(p, results, user) || 'I could not find anything for that question.';
  return { text, display: results.flatMap((r) => r.out.display || []), toolCalls: results.map((r) => ({ name: r.name, input: r.input })), ctx };
}

async function claudeTurn(user, conv, message) {
  const ctx = JSON.parse(conv.context_json || '{}');
  const messages = JSON.parse(conv.messages_json || '[]');
  const access = describeAccess(user);
  const today = new Date().toISOString().slice(0, 10);
  // Per-request facts go in the user turn so the system prompt + tools stay cacheable.
  messages.push({ role: 'user', content: `[context — today ${today}; user ${user.name}, role ${access.roleLabel}, data scope ${access.scope}; pending alert threshold ${getSettingInt('pending_alert_days')} days]\n${message}` });
  const display = [];
  const toolCalls = [];
  let text = '';
  for (let round = 0; round <= config.ai.maxToolRounds; round++) {
    const res = await anthropic().beta.messages.create({
      model: config.ai.model,
      max_tokens: 16000,
      system: SYSTEM_PROMPT,
      tools: toolDefinitions(),
      messages,
      thinking: { type: 'adaptive' },
      output_config: { effort: config.ai.effort },
      cache_control: { type: 'ephemeral' },
      // Server-side fallback if a safety classifier declines the request.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    messages.push({ role: 'assistant', content: res.content }); // keep every block (incl. thinking) unchanged
    if (res.stop_reason === 'refusal') { text = 'I can\'t help with that request.'; break; }
    if (res.stop_reason === 'max_tokens') { text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') + '\n\n_(Answer cut short — please narrow the question.)_'; break; }
    if (res.stop_reason === 'pause_turn') continue;
    const uses = res.content.filter((b) => b.type === 'tool_use');
    if (res.stop_reason !== 'tool_use' || !uses.length) { text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(); break; }
    const results = uses.map((u) => {
      const out = runTool(user, u.name, u.input);
      toolCalls.push({ name: u.name, input: u.input });
      display.push(...(out.display || []));
      updateContext(ctx, u.name, u.input, out);
      return { type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out.model), ...(out.error ? { is_error: true } : {}) };
    });
    messages.push({ role: 'user', content: results }); // all results of one turn in one message
    if (round === config.ai.maxToolRounds) text = 'I stopped after several lookups without a final answer — please rephrase or narrow the question.';
  }
  return { text, display, toolCalls, ctx, messages };
}

export async function chat(user, { conversationId, message }) {
  const msg = String(message || '').slice(0, 2000).trim();
  if (!msg) throw Object.assign(new Error('Empty message'), { status: 400 });
  const conv = loadConversation(user, conversationId);
  let r, engine = 'rules', notice = null;
  if (claudeAvailable()) {
    try { r = await claudeTurn(user, conv, msg); engine = 'claude'; }
    catch (e) {
      notice = `AI service unavailable (${e.status || e.name}); answered with the built-in engine instead.`;
      r = await rulesTurn(user, conv, msg);
    }
  } else r = await rulesTurn(user, conv, msg);
  const transcript = JSON.parse(conv.transcript_json || '[]');
  const reply = { role: 'assistant', text: r.text, display: r.display, engine, notice, at: nowIso() };
  transcript.push({ role: 'user', text: msg, at: nowIso() }, reply);
  saveConversation(conv, {
    context_json: JSON.stringify(r.ctx), transcript_json: JSON.stringify(transcript.slice(-100)),
    ...(r.messages ? { messages_json: JSON.stringify(r.messages) } : {}),
  });
  audit({ user, action: 'ai.query', resourceType: 'conversation', resourceId: conv.id, details: { engine, question: msg, tools: r.toolCalls } });
  return { conversationId: conv.id, ...reply };
}

/** Execute a confirmed pending action. Only the user who received the proposal may confirm it. */
export async function decidePendingAction(user, actionId, decision) {
  const a = get('SELECT * FROM pending_actions WHERE id = ? AND user_id = ?', [actionId, user.id]);
  if (!a) throw Object.assign(new Error('Action not found'), { status: 404 });
  if (a.status !== 'pending') throw Object.assign(new Error(`Action already ${a.status}`), { status: 409 });
  if (Date.now() - new Date(a.created_at + 'Z').getTime() > 30 * 60_000) {
    run(`UPDATE pending_actions SET status='expired', decided_at=? WHERE id=?`, [nowIso(), a.id]);
    throw Object.assign(new Error('This proposal expired. Ask again to prepare a fresh one.'), { status: 410 });
  }
  if (decision === 'reject') {
    run(`UPDATE pending_actions SET status='rejected', decided_at=? WHERE id=?`, [nowIso(), a.id]);
    audit({ user, action: 'crm.update_rejected', resourceType: 'policy', resourceId: a.policy_id, details: { actionId: a.id } });
    return { status: 'rejected' };
  }
  const payload = JSON.parse(a.payload_json);
  const result = await updateCrmFields({ policyId: a.policy_id, changes: payload.changes, actor: user, reason: `Confirmed by user from AI proposal ${a.id}`, source: payload.source });
  if (result.confirmed) {
    run(`UPDATE discrepancies SET status='resolved_crm_updated', resolved_by=?, resolved_at=datetime('now'), resolution_note=? WHERE id IN (${payload.discrepancyIds.map(() => '?').join(',')}) AND status='open'`,
      [user.id, `CRM updated by ${user.name}; read-back verified`, ...payload.discrepancyIds]);
  }
  run('UPDATE pending_actions SET status=?, decided_at=?, result_json=? WHERE id=?', [result.confirmed ? 'executed' : 'failed', nowIso(), JSON.stringify(result), a.id]);
  return { status: result.confirmed ? 'executed' : 'failed', result };
}

export function engineStatus() {
  return {
    engine: claudeAvailable() ? 'claude' : 'rules',
    model: claudeAvailable() ? config.ai.model : null,
    providerApproved: config.ai.providerApproved,
    note: claudeAvailable() ? null : 'AI provider not yet approved for client data (AI_PROVIDER_APPROVED=false) — using the built-in deterministic engine.',
  };
}
