// Notification service: in-app, email and optional SMS, per-user preferences.
// Email/SMS bodies carry no client names or medical/financial details (they
// leave our security boundary) — only a masked policy reference and a link.
import nodemailer from 'nodemailer';
import { all, get, run, nowIso } from '../db/index.js';
import { config } from '../config.js';
import { decrypt } from '../security/crypto.js';
import { canSeeAgent } from '../auth/rbac.js';

export const EVENT_TYPES = {
  approved:          { label: 'Application approved' },
  issued:            { label: 'Policy issued' },
  paid:              { label: 'Policy paid / in force' },
  declined:          { label: 'Application declined or postponed' },
  canceled:          { label: 'Policy canceled / lapsed' },
  withdrawn:         { label: 'Application withdrawn / not taken' },
  new_requirement:   { label: 'New underwriting requirement' },
  pending_threshold: { label: 'Pending beyond threshold' },
  unpaid_threshold:  { label: 'Issued but unpaid beyond threshold' },
  discrepancy:       { label: 'Carrier / CRM mismatch' },
  review_needed:     { label: 'Record needs human review (unmapped status, unmatched record)' },
  sync_failure:      { label: 'Carrier or CRM sync failure' },
  premium_behind:    { label: 'Premium past due / in grace period' },
  access_request:    { label: 'Someone requested access' },
  email_review:      { label: 'Carrier email needs review' },
  quiet_cases:       { label: 'Cases due for a carrier check (daily list)' },
};

// Defaults when a user has not set preferences. own = policies the user writes.
const DEFAULTS = {
  agent:         { in_app: Object.keys(EVENT_TYPES).filter((e) => !['sync_failure', 'review_needed', 'discrepancy', 'access_request', 'email_review', 'quiet_cases'].includes(e)), email: ['declined', 'new_requirement', 'unpaid_threshold'], sms: [] },
  sales_manager: { in_app: ['premium_behind', 'declined', 'canceled', 'pending_threshold', 'unpaid_threshold', 'issued', 'paid'], email: ['declined', 'canceled'], sms: [] },
  owner:         { in_app: ['declined', 'canceled', 'unpaid_threshold', 'premium_behind', 'discrepancy', 'sync_failure', 'paid', 'access_request'], email: ['sync_failure', 'access_request'], sms: [] },
  admin:         { in_app: ['discrepancy', 'sync_failure', 'review_needed', 'access_request', 'email_review'], email: ['sync_failure', 'access_request'], sms: [] },
  csr:           { in_app: ['premium_behind', 'new_requirement', 'discrepancy', 'pending_threshold', 'unpaid_threshold', 'review_needed', 'declined', 'email_review', 'quiet_cases'], email: ['quiet_cases'], sms: [] },
};

export function prefsFor(user) {
  const saved = Object.fromEntries(all('SELECT * FROM notification_prefs WHERE user_id = ?', [user.id]).map((r) => [r.event_type, r]));
  const d = DEFAULTS[user.role];
  return Object.fromEntries(Object.keys(EVENT_TYPES).map((e) => [e, saved[e]
    ? { in_app: !!saved[e].in_app, email: !!saved[e].email, sms: !!saved[e].sms }
    : { in_app: d.in_app.includes(e), email: d.email.includes(e), sms: d.sms.includes(e) }]));
}

export function savePrefs(userId, prefs) {
  for (const [e, p] of Object.entries(prefs)) {
    if (!EVENT_TYPES[e]) continue;
    run(`INSERT INTO notification_prefs(user_id,event_type,in_app,email,sms) VALUES(?,?,?,?,?)
         ON CONFLICT(user_id,event_type) DO UPDATE SET in_app=excluded.in_app,email=excluded.email,sms=excluded.sms`,
    [userId, e, p.in_app ? 1 : 0, p.email ? 1 : 0, p.sms ? 1 : 0]);
  }
}

const mask = (s) => (s ? `…${String(s).slice(-4)}` : 'pending number');

/**
 * Emit an event. policy (optional) is a policies row; recipients are limited to
 * users allowed to see that policy. Agency-level events (no policy) go to owner/admin/csr.
 */
export function emit(eventType, { policy = null, title, body, dedupeKey, roles = null, link: linkHash = null }) {
  const users = all('SELECT * FROM users WHERE active = 1');
  let delivered = 0;
  for (const u of users) {
    if (policy) {
      const own = u.agent_id && u.agent_id === policy.agent_id;
      if (!own && !canSeeAgent(u, policy.agent_id)) continue; // never notify about policies the user cannot see
    } else if (!(roles || ['owner', 'admin', 'csr']).includes(u.role)) continue;
    if (roles && !roles.includes(u.role)) continue;
    const pref = prefsFor(u)[eventType];
    if (!pref) continue;
    const key = dedupeKey ? `${eventType}:${dedupeKey}` : null;
    if (pref.in_app) {
      const r = run(`INSERT OR IGNORE INTO notifications(user_id,event_type,title,body,policy_id,dedupe_key) VALUES(?,?,?,?,?,?)`,
        [u.id, eventType, title, body || null, policy?.id || null, key]);
      if (r.changes === 0 && key) continue; // already notified for this exact event
      delivered++;
    }
    const safeSubject = `[Agency AI CSR] ${EVENT_TYPES[eventType].label}${policy ? ` — policy ${mask(policy.policy_number || policy.application_number)}` : ''}`;
    const link = `${config.publicUrl}/${linkHash || (policy ? `#/policy/${policy.id}` : '#/notifications')}`;
    if (pref.email && u.email) {
      run('INSERT INTO outbox(channel,to_addr,subject,body) VALUES(?,?,?,?)', ['email', u.email, safeSubject,
        `${EVENT_TYPES[eventType].label}.\n\nSign in to view the details: ${link}\n\nThis message intentionally contains no client information.`]);
    }
    if (pref.sms && u.phone_enc) {
      run('INSERT INTO outbox(channel,to_addr,subject,body) VALUES(?,?,?,?)', ['sms', decrypt(u.phone_enc), null, `${safeSubject}. Sign in to view.`]);
    }
  }
  return delivered;
}

let transporter = null;
async function sendEmail(m) {
  if (!config.email.smtpUrl) return { status: 'not_configured' };
  transporter ||= nodemailer.createTransport(config.email.smtpUrl);
  await transporter.sendMail({ from: config.email.from, to: m.to_addr, subject: m.subject, text: m.body });
  return { status: 'sent' };
}
async function sendSms(m) {
  const s = config.sms;
  if (s.provider !== 'twilio' || !s.twilioAccountSid || !s.twilioAuthToken || !s.from) return { status: 'not_configured' };
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${s.twilioAccountSid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${s.twilioAccountSid}:${s.twilioAuthToken}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: m.to_addr, From: s.from, Body: m.body }),
  });
  if (!res.ok) throw new Error(`Twilio ${res.status}`);
  return { status: 'sent' };
}

/** Deliver queued email/SMS. Unconfigured channels are marked, not silently dropped. */
export async function flushOutbox() {
  const queued = all(`SELECT * FROM outbox WHERE status = 'queued' ORDER BY id LIMIT 100`);
  for (const m of queued) {
    try {
      const r = m.channel === 'email' ? await sendEmail(m) : await sendSms(m);
      run('UPDATE outbox SET status=?, sent_at=? WHERE id=?', [r.status, r.status === 'sent' ? nowIso() : null, m.id]);
    } catch (e) {
      run('UPDATE outbox SET status=?, error=? WHERE id=?', ['failed', e.message, m.id]);
    }
  }
  return queued.length;
}

export const unreadCount = (userId) => get('SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND read_at IS NULL', [userId]).n;
