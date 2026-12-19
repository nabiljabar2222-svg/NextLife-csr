// The tracking mailbox: a dedicated inbox (e.g. a Gmail account) that carrier status emails
// are forwarded to. The app checks it over IMAP on a schedule, reads new messages, and marks
// them read. The mailbox password (an app password) lives only in the encrypted vault.
import { ImapFlow } from 'imapflow';
import { config } from '../config.js';
import { getSetting, setSetting, nowIso } from '../db/index.js';
import { getSecret, putSecret } from '../security/vault.js';
import { audit } from '../audit/audit.js';
import { parseRaw, processEmail } from './intake.js';

const HOST = /^[a-z0-9.-]{3,253}$/i;
const MAX_PER_CHECK = 50;

export function mailboxInfo() {
  const last = getSetting('email_last_check');
  return {
    host: getSetting('email_imap_host') || '', port: Number(getSetting('email_imap_port') || 993), user: getSetting('email_imap_user') || '',
    folder: getSetting('email_imap_folder') || 'INBOX', hasPassword: !!getSecret('email.imap_password'),
    enabled: getSetting('email_enabled') === '1', everyMinutes: Number(getSetting('email_check_minutes') || 10),
    lastCheck: last ? JSON.parse(last) : null, editable: !config.demoMode,
  };
}

export function saveMailbox(b, actor) {
  if (config.demoMode) return { status: 403, error: 'Connecting a real mailbox is turned off on the demo, because anyone with the demo link can sign in. Use Paste or Upload to try it, and connect the mailbox on your live setup.' };
  const host = String(b.host || '').trim().toLowerCase();
  const user = String(b.user || '').trim();
  const folder = String(b.folder || 'INBOX').trim() || 'INBOX';
  const port = Number(b.port || 993);
  const every = Number(b.everyMinutes || 10);
  if (!HOST.test(host) || /^(localhost|127\.|10\.|192\.168\.)/.test(host)) return { status: 400, error: 'Enter the mail server, for example imap.gmail.com.' };
  if (!(port > 0 && port < 65536)) return { status: 400, error: 'Port must be a number (993 for most providers).' };
  if (!user || user.length > 254) return { status: 400, error: 'Enter the mailbox sign-in (its email address).' };
  if (folder.length > 100) return { status: 400, error: 'Folder name is too long.' };
  if (!(every >= 5 && every <= 1440)) return { status: 400, error: 'Check every 5 to 1440 minutes.' };
  const raw = b.password == null ? '' : String(b.password);
  // Gmail shows app passwords in groups of four with spaces; the spaces are not part of it.
  const pw = host === 'imap.gmail.com' ? raw.replace(/\s+/g, '') : raw.trim();
  if (!pw && !getSecret('email.imap_password')) return { status: 400, error: 'Enter the mailbox app password.' };
  setSetting('email_imap_host', host); setSetting('email_imap_port', port); setSetting('email_imap_user', user);
  setSetting('email_imap_folder', folder); setSetting('email_check_minutes', every);
  setSetting('email_enabled', b.enabled === false ? '0' : '1');
  if (pw) putSecret('email.imap_password', pw, actor.email);
  audit({ user: actor, action: 'email.mailbox_update', resourceType: 'integration', resourceId: 'email', details: { host, port, user, folder, every, passwordChanged: !!pw, enabled: b.enabled !== false } });
  return { ok: true, mailbox: mailboxInfo() };
}

function client() {
  const m = mailboxInfo();
  return new ImapFlow({ host: m.host, port: m.port, secure: m.port === 993, auth: { user: m.user, pass: getSecret('email.imap_password') }, logger: false,
    socketTimeout: 60_000, greetingTimeout: 15_000 });
}

/** Read unread messages in the folder, process each, mark them read. */
export async function checkMailbox({ trigger = 'schedule', user = null } = {}) {
  const m = mailboxInfo();
  if (!m.host || !m.user || !m.hasPassword) return { ok: false, message: 'The mailbox is not set up yet.' };
  const result = { ok: true, at: nowIso(), trigger, read: 0, applied: 0, review: 0, noUpdate: 0, duplicates: 0 };
  const c = client();
  try {
    await c.connect();
    const lock = await c.getMailboxLock(m.folder);
    try {
      const uids = (await c.search({ seen: false }, { uid: true })) || [];
      for (const uid of uids.slice(0, MAX_PER_CHECK)) {
        const msg = await c.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
        if (!msg?.source) continue;
        const parsed = await parseRaw(msg.source);
        const out = await processEmail(parsed, { intake: 'mailbox', receivedAt: parsed.date || (msg.internalDate ? new Date(msg.internalDate).toISOString() : null) });
        result.read++;
        if (out.duplicate) result.duplicates++;
        else if (out.outcome === 'applied') result.applied++;
        else if (out.outcome === 'needs_review') result.review++;
        else result.noUpdate++;
        await c.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
      }
      result.remaining = Math.max(0, uids.length - MAX_PER_CHECK);
    } finally { lock.release(); }
    await c.logout();
    result.message = `Read ${result.read} new email(s): ${result.applied} recorded automatically, ${result.review} for review, ${result.noUpdate} with no update.`;
  } catch (e) {
    try { c.close(); } catch { /* */ }
    const auth = /auth|login|credentials|invalid/i.test(`${e.responseText || ''} ${e.message}`);
    Object.assign(result, { ok: false, message: auth ? 'The mail server refused the sign-in. Check the address and app password.' : `Could not check the mailbox: ${String(e.responseText || e.message).slice(0, 200)}` });
  }
  setSetting('email_last_check', JSON.stringify(result));
  audit({ user, actor: user ? undefined : 'system:carrier-email', action: 'email.mailbox_check', resourceType: 'integration', resourceId: 'email', outcome: result.ok ? 'success' : 'failure',
    details: { trigger, read: result.read, applied: result.applied, review: result.review, error: result.ok ? null : result.message } });
  return result;
}

export function mailboxDue() {
  const m = mailboxInfo();
  if (!m.enabled || !m.hasPassword || !m.host) return false;
  const last = m.lastCheck?.at ? Date.parse(m.lastCheck.at) : 0;
  return Date.now() - last >= m.everyMinutes * 60_000;
}
