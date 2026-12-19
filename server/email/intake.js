// Carrier email intake. An email is stored encrypted, read, and then either:
//   applied       carrier, policy and one clear, non-adverse status are all certain
//   needs_review  anything uncertain or adverse; a CSR picks the policy/status and confirms
//   no_update     nothing to record (no status found, or the policy already shows it)
// Applied and confirmed updates go through the same audited carrier path as a portal check-in.
import crypto from 'node:crypto';
import { simpleParser } from 'mailparser';
import { all, get, run, nowIso } from '../db/index.js';
import { encrypt, decrypt } from '../security/crypto.js';
import { audit } from '../audit/audit.js';
import { emit } from '../notifications/notificationService.js';
import { getCarrier, adapterFor } from '../carriers/registry.js';
import { ingestPortalEntry } from '../sync/carrierSync.js';
import { isStatus, STATUS_LABEL } from '../normalization/statuses.js';
import { readEmail, decide, policyById } from './reader.js';

const MAX_TEXT = 100_000;
const PREMIUM = ['current', 'grace_period', 'past_due', 'lapsed'];

function htmlToText(html) {
  return String(html || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

/** Raw RFC 822 message (from the mailbox or an uploaded .eml file). */
export async function parseRaw(raw) {
  const m = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
  const text = (m.text && m.text.trim()) || htmlToText(m.html);
  return { messageId: m.messageId || null, from: m.from?.text || '', subject: m.subject || '', date: m.date ? m.date.toISOString() : null, text };
}

/** Pasted text: an optional "Subject:" / "From:" line is picked up; the rest is the body. */
export function parsePasted(pasted) {
  const text = String(pasted || '').slice(0, MAX_TEXT);
  return { messageId: null, from: (/^\s*From:\s*(.+)$/im.exec(text) || [])[1] || '', subject: (/^\s*Subject:\s*(.+)$/im.exec(text) || [])[1] || '', date: null, text };
}

const keyFor = (e) => e.messageId ? `mid:${e.messageId}` : `sha:${crypto.createHash('sha256').update(`${e.subject}\n${e.text}`).digest('hex')}`;

export async function processEmail(e, { intake, user = null, receivedAt = null } = {}) {
  const text = String(e.text || '').slice(0, MAX_TEXT);
  if (!text.trim()) return { error: 'The email has no text to read.' };
  const key = keyFor({ ...e, text });
  const dup = get('SELECT id, outcome FROM carrier_emails WHERE message_key = ?', [key]);
  if (dup) return { duplicate: true, id: dup.id, outcome: dup.outcome };

  const found = readEmail({ from: e.from, subject: e.subject, text });
  let policy = found.policyCandidates.length === 1 ? policyById(found.policyCandidates[0]) : null;
  let d;
  if (found.policyCandidates.length > 1) d = { ...decide(found, null), review: 'The email matches more than one policy.' };
  else if (policy && found.carrierId && policy.carrier_id !== found.carrierId) { d = { ...decide(found, null), review: 'The sender and the policy belong to different carriers.' }; policy = null; }
  else d = decide(found, policy);
  if (!d.none && !d.review && policy && !adapterFor(getCarrier(policy.carrier_id)).manual) d.review = 'This carrier has a data connection; check the email against it.';

  let outcome = d.none ? 'no_update' : d.review ? 'needs_review' : d.same ? 'no_update' : 'applied';
  let reason = d.none ? (found.carrierId || policy ? 'No status update found in this email.' : 'Not recognized as a carrier status email.')
    : d.review || (d.same ? 'The policy already shows this.' : null);
  if (outcome === 'needs_review' && !found.carrierId && !policy && !found.findings.length && !found.payments.length) { outcome = 'no_update'; reason = 'Not recognized as a carrier status email.'; }

  const detected = { ...found, decision: d.none ? null : { stdStatus: d.stdStatus || null, statusRaw: d.statusRaw || null, premiumStatus: d.premiumStatus || null,
    actionRequired: d.actionRequired || null, adverse: !!d.adverse, evidence: d.evidence || [] } };
  const id = run(`INSERT INTO carrier_emails(message_key,received_at,intake,from_enc,subject_enc,body_enc,carrier_id,policy_id,detected_json,outcome,review_reason)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`, [key, receivedAt || e.date || nowIso(), intake, encrypt(e.from || ''), encrypt(e.subject || ''), encrypt(text),
    found.carrierId || policy?.carrier_id || null, policy?.id || null, JSON.stringify(detected), outcome, reason]).lastInsertRowid;

  if (outcome === 'applied') {
    try {
      await ingestPortalEntry(policy.id, entryFrom(d, policy), { enteredBy: null, trigger: 'email', via: 'email' });
    } catch (err) {
      outcome = 'needs_review'; reason = `Could not record it automatically: ${err.message}`;
      run('UPDATE carrier_emails SET outcome=?, review_reason=? WHERE id=?', [outcome, reason, id]);
    }
  }
  if (outcome === 'needs_review') {
    emit('email_review', { title: 'A carrier email needs review', body: reason, dedupeKey: `email:${id}`, roles: ['owner', 'admin', 'csr'], link: '#/emails' });
  }
  audit({ user, actor: user ? undefined : 'system:carrier-email', action: 'carrier_email.intake', resourceType: 'carrier_email', resourceId: String(id),
    outcome: outcome === 'applied' ? 'success' : 'info', details: { intake, outcome, reason, carrierId: found.carrierId, policyId: policy?.id || null, status: d.stdStatus || null } });
  return { id, outcome, reason, policyId: policy?.id || null, status: d.stdStatus || null };
}

function entryFrom(d, policy, overrides = {}) {
  const entry = { statusRaw: (overrides.statusRaw || d.statusRaw || '').slice(0, 200), stdStatus: overrides.stdStatus || d.stdStatus || policy.std_status };
  const prem = overrides.premiumStatus !== undefined ? overrides.premiumStatus : d.premiumStatus;
  if (prem) entry.premiumStatus = prem;
  const act = overrides.actionRequired !== undefined ? overrides.actionRequired : d.actionRequired;
  if (act) entry.actionRequired = String(act).slice(0, 1000);
  return entry;
}

/** A CSR confirms (and may correct) what the email says. */
export async function confirmEmail(id, body, user) {
  const r = get('SELECT * FROM carrier_emails WHERE id = ?', [id]);
  if (!r) return { status: 404, error: 'Email not found' };
  if (!['needs_review', 'no_update'].includes(r.outcome)) return { status: 409, error: `This email was already ${r.outcome.replace('_', ' ')}.` };
  const policy = policyById(body.policyId || r.policy_id);
  if (!policy) return { status: 400, error: 'Choose the policy this email is about.' };
  if (!isStatus(body.stdStatus) || body.stdStatus === 'UNMAPPED') return { status: 400, error: 'Choose the status the email shows.' };
  if (body.premiumStatus && !PREMIUM.includes(body.premiumStatus)) return { status: 400, error: 'Unknown premium status.' };
  if (!adapterFor(getCarrier(policy.carrier_id)).manual) return { status: 400, error: 'This carrier has a data connection; record changes there.' };
  const d = JSON.parse(r.detected_json).decision || {};
  const statusRaw = String(body.statusRaw || d.statusRaw || '').trim();
  if (!statusRaw) return { status: 400, error: 'Copy the sentence from the email that shows the status.' };
  await ingestPortalEntry(policy.id, entryFrom(d, policy, { stdStatus: body.stdStatus, premiumStatus: body.premiumStatus || null, statusRaw, actionRequired: body.actionRequired }),
    { enteredBy: user.name, trigger: 'email', via: 'email' });
  run(`UPDATE carrier_emails SET outcome='confirmed', policy_id=?, carrier_id=?, decided_by=?, decided_at=? WHERE id=?`, [policy.id, policy.carrier_id, user.id, nowIso(), id]);
  audit({ user, action: 'carrier_email.confirm', resourceType: 'carrier_email', resourceId: String(id),
    details: { policyId: policy.id, stdStatus: body.stdStatus, premiumStatus: body.premiumStatus || null, detected: d.stdStatus || null } });
  return { ok: true };
}

export function dismissEmail(id, { note }, user) {
  const r = get('SELECT outcome FROM carrier_emails WHERE id = ?', [id]);
  if (!r) return { status: 404, error: 'Email not found' };
  if (r.outcome !== 'needs_review') return { status: 409, error: 'Only emails waiting for review can be dismissed.' };
  run(`UPDATE carrier_emails SET outcome='dismissed', review_reason=COALESCE(?, review_reason), decided_by=?, decided_at=? WHERE id=?`, [note ? String(note).slice(0, 300) : null, user.id, nowIso(), id]);
  audit({ user, action: 'carrier_email.dismiss', resourceType: 'carrier_email', resourceId: String(id) });
  return { ok: true };
}

function policySummary(id) {
  if (!id) return null;
  const p = get(`SELECT p.id, p.policy_number, p.application_number, p.std_status, p.premium_status, ca.name AS carrier, c.first_name, c.last_name, a.name AS agent
    FROM policies p JOIN carriers ca ON ca.id = p.carrier_id JOIN clients c ON c.id = p.client_id LEFT JOIN agents a ON a.id = p.agent_id WHERE p.id = ?`, [id]);
  return p && { id: p.id, client: `${p.first_name} ${p.last_name}`.trim(), carrier: p.carrier, agent: p.agent, number: p.policy_number || p.application_number,
    status: p.std_status, statusLabel: STATUS_LABEL[p.std_status], premiumStatus: p.premium_status };
}

export function listEmails({ outcome = null, limit = 200 } = {}) {
  const rows = all(`SELECT e.*, u.name AS decided_by_name FROM carrier_emails e LEFT JOIN users u ON u.id = e.decided_by
    ${outcome ? 'WHERE e.outcome = ?' : ''} ORDER BY e.outcome = 'needs_review' DESC, e.received_at DESC LIMIT ?`, outcome ? [outcome, limit] : [limit]);
  return rows.map((r) => {
    const det = JSON.parse(r.detected_json);
    const body = decrypt(r.body_enc);
    return {
      id: r.id, receivedAt: r.received_at, intake: r.intake, from: decrypt(r.from_enc), subject: decrypt(r.subject_enc),
      snippet: body.replace(/\s+/g, ' ').slice(0, 220), outcome: r.outcome, reason: r.review_reason, decidedBy: r.decided_by_name, decidedAt: r.decided_at,
      carrier: r.carrier_id ? getCarrier(r.carrier_id)?.name : null, carrierHow: det.carrierHow, policy: policySummary(r.policy_id),
      candidates: [...new Set([...(det.policyCandidates || []), ...(det.nameCandidates || [])])].filter((x) => x !== r.policy_id).map(policySummary).filter(Boolean),
      decision: det.decision ? { ...det.decision, statusLabel: det.decision.stdStatus ? STATUS_LABEL[det.decision.stdStatus] : null } : null,
    };
  });
}

export function getEmailBody(id) {
  const r = get('SELECT body_enc FROM carrier_emails WHERE id = ?', [id]);
  return r ? decrypt(r.body_enc) : null;
}

export const emailCounts = () => Object.fromEntries(all('SELECT outcome, COUNT(*) n FROM carrier_emails GROUP BY outcome').map((r) => [r.outcome, r.n]));
