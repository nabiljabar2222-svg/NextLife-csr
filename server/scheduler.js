// Monitoring scheduler: carrier polling (webhook carriers poll only as a slow
// safety net), CRM sync, threshold alerts, outbox delivery and data retention.
import { all, run, get, getSettingInt, nowIso } from './db/index.js';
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
    await flushOutbox();
    const lastPurge = get(`SELECT value FROM settings WHERE key = 'last_retention_purge'`)?.value;
    if (minutesSince(lastPurge) > 1440) { retentionPurge(); run(`INSERT INTO settings(key,value) VALUES('last_retention_purge',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [nowIso()]); }
  } finally { running = false; }
}

export function startScheduler() {
  if (!config.scheduler.enabled) return null;
  return setInterval(() => tick().catch((e) => console.error('[scheduler]', e.message)), config.scheduler.tickSeconds * 1000);
}
