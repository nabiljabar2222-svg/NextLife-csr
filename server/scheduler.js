// Monitoring scheduler: carrier polling (webhook carriers poll only as a slow
// safety net), CRM sync, threshold alerts, outbox delivery and data retention.
import { all, run, get, getSetting, setSetting, getSettingInt, nowIso } from './db/index.js';
import { adapterFor } from './carriers/registry.js';
import { syncCarrier } from './sync/carrierSync.js';
import { syncFromCrm } from './crm/crmService.js';
import { crmSyncAllowed } from './crm/connection.js';
import { mailboxDue, checkMailbox } from './email/mailbox.js';
import { emit, flushOutbox } from './notifications/notificationService.js';
import { audit } from './audit/audit.js';
import { config } from './config.js';

const minutesSince = (iso) => (iso ? (Date.now() - new Date(iso).getTime()) / 60_000 : Infinity);
let running = false;

export function thresholdAlerts() {
  const pendDays = getSettingInt('pending_alert_days');
  const unpaidDays = getSettingInt('unpaid_alert_days');
  const q = (where, params) => all(`SELECT p.*, c.first_name || ' ' || c.last_name AS client_name FROM policies p JOIN clients c ON c.id = p.client_id WHERE ${where}`, params);
  let n = 0;
  for (const p of q(`p.std_status IN ('APP_SUBMITTED','PENDING_UW','REQUIREMENTS_NEEDED','APPROVED') AND julianday('now') - julianday(p.app_submitted_date) > ?`, [pendDays])) {
    n += emit('pending_threshold', { policy: p, title: `${p.client_name} — pending more than ${pendDays} days`, body: p.policy_number || p.application_number, dedupeKey: `pend:${p.id}:${pendDays}` });
  }
  for (const p of q(`p.std_status = 'ISSUED_NOT_PAID' AND julianday('now') - julianday(IFNULL(p.issue_date, p.std_status_date)) > ?`, [unpaidDays])) {
    n += emit('unpaid_threshold', { policy: p, title: `${p.client_name} — issued ${unpaidDays}+ days ago, first premium not received`, body: p.policy_number, dedupeKey: `unpaid:${p.id}:${unpaidDays}` });
  }
  return n;
}

/**
 * Once a day, a short to-do list for the CSRs: open cases due for a carrier check, carrier
 * emails waiting for review, premiums behind and open requirements. The email version
 * carries counts only, never client information.
 */
export function dailyDigest({ force = false } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  if (!force && (getSetting('last_digest_date') === today || new Date().getUTCHours() < getSettingInt('digest_hour_utc'))) return null;
  setSetting('last_digest_date', today);
  const days = getSettingInt('portal_check_days');
  const one = (sql, p = []) => get(sql, p).n;
  const c = {
    due: one(`SELECT COUNT(*) n FROM policies p JOIN carriers ca ON ca.id = p.carrier_id WHERE ca.integration_type = 'manual_entry'
      AND p.std_status IN ('APP_SUBMITTED','PENDING_UW','REQUIREMENTS_NEEDED','APPROVED','ISSUED','ISSUED_NOT_PAID')
      AND (p.last_carrier_sync IS NULL OR julianday('now') - julianday(p.last_carrier_sync) > ?)`, [days]),
    emails: one(`SELECT COUNT(*) n FROM carrier_emails WHERE outcome = 'needs_review'`),
    behind: one(`SELECT COUNT(*) n FROM policies WHERE std_status = 'PAID_IN_FORCE' AND premium_status IN ('grace_period','past_due')`),
    reqs: one(`SELECT COUNT(*) n FROM policies WHERE std_status = 'REQUIREMENTS_NEEDED'`),
  };
  if (!c.due && !c.emails && !c.behind && !c.reqs) return { ...c, sent: 0 };
  const parts = [c.due && `${c.due} case${c.due === 1 ? '' : 's'} due for a carrier check`, c.emails && `${c.emails} carrier email${c.emails === 1 ? '' : 's'} to review`,
    c.behind && `${c.behind} premium${c.behind === 1 ? '' : 's'} behind`, c.reqs && `${c.reqs} case${c.reqs === 1 ? '' : 's'} waiting on requirements`].filter(Boolean);
  const sent = emit('quiet_cases', { title: `Today: ${parts.join(' · ')}`, body: 'Start with Portal Check-ins and Carrier Emails.', dedupeKey: `digest:${today}`, roles: ['csr', 'admin', 'owner'], link: '#/checkins' });
  return { ...c, sent };
}

export function retentionPurge() {
  const del = (sql, days) => run(sql, [`-${days} days`]).changes;
  const stats = {
    conversations: del(`DELETE FROM conversations WHERE updated_at < datetime('now', ?)`, getSettingInt('retention_conversation_days')),
    notifications: del(`DELETE FROM notifications WHERE created_at < datetime('now', ?)`, getSettingInt('retention_notification_days')),
    outbox: del(`DELETE FROM outbox WHERE created_at < datetime('now', ?)`, 30),
    sessions: run(`DELETE FROM sessions WHERE (revoked = 1 OR expires_at < ?) AND last_seen < datetime('now','-7 days')`, [nowIso()]).changes,
    pendingActions: run(`UPDATE pending_actions SET status='expired' WHERE status='pending' AND created_at < datetime('now','-30 minutes')`).changes,
    audit: del(`DELETE FROM audit_log WHERE ts < strftime('%Y-%m-%dT%H:%M:%fZ','now', ?)`, getSettingInt('retention_audit_days')),
  };
  if (Object.values(stats).some(Boolean)) audit({ actor: 'system:retention', action: 'retention.purge', details: stats });
  return stats;
}

export async function tick() {
  if (running) return;
  running = true;
  try {
    for (const c of all('SELECT * FROM carriers WHERE enabled = 1 AND poll_minutes > 0')) {
      let pull = false;
      try { pull = adapterFor(c).supportsPull; } catch { pull = false; }
      // Webhook carriers push changes; poll them at most daily as reconciliation.
      const every = c.supports_webhooks ? Math.max(c.poll_minutes, 1440) : c.poll_minutes;
      if (pull && minutesSince(c.last_sync_at) >= every) await syncCarrier(c.id, { trigger: 'schedule' }).catch(() => {});
    }
    const lastCrm = get(`SELECT MAX(started_at) t FROM sync_runs WHERE source = 'crm'`)?.t;
    if (crmSyncAllowed() && minutesSince(lastCrm) >= getSettingInt('crm_sync_minutes')) await syncFromCrm({ trigger: 'schedule' }).catch(() => {});
    if (mailboxDue()) await checkMailbox({ trigger: 'schedule' }).catch(() => {});
    thresholdAlerts();
    dailyDigest();
    await flushOutbox();
    const lastPurge = get(`SELECT value FROM settings WHERE key = 'last_retention_purge'`)?.value;
    if (minutesSince(lastPurge) > 1440) { retentionPurge(); run(`INSERT INTO settings(key,value) VALUES('last_retention_purge',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [nowIso()]); }
  } finally { running = false; }
}

export function startScheduler() {
  if (!config.scheduler.enabled) return null;
  return setInterval(() => tick().catch((e) => console.error('[scheduler]', e.message)), config.scheduler.tickSeconds * 1000);
}
