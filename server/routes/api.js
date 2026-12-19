import express from 'express';
import { all, get, run, getSetting, getSettingInt, setSetting, DEFAULT_SETTINGS } from '../db/index.js';
import { config } from '../config.js';
import { login, verifyMfa, logout, requireAuth, requirePerm, activeSessions, revokeUserSessions } from '../auth/auth.js';
import { can, describeAccess, ROLES, canSeeAgent } from '../auth/rbac.js';
import { audit, verifyAuditChain } from '../audit/audit.js';
import { hashPassword, passwordPolicyError, encrypt, decrypt, newTotpSecret, totp } from '../security/crypto.js';
import { listSecrets, putSecret } from '../security/vault.js';
import * as Q from '../reporting/queries.js';
import { chat, decidePendingAction, engineStatus } from '../ai/orchestrator.js';
import { runTool } from '../ai/tools.js';
import { listCarriers, getCarrier, adapterFor, capabilityMatrix } from '../carriers/registry.js';
import { syncCarrier, ingestUpload, ingestWebhook, ingestPortalEntry } from '../sync/carrierSync.js';
import { syncFromCrm, crmRecordUrl, crmChangeHistory, describeCrm, resetCrmAdapter } from '../crm/crmService.js';
import { connectionInfo, saveConnection, testConnection, crmMode } from '../crm/connection.js';
import { parseRaw, parsePasted, processEmail, confirmEmail, dismissEmail, listEmails, getEmailBody, emailCounts } from '../email/intake.js';
import { mailboxInfo, saveMailbox, checkMailbox } from '../email/mailbox.js';
import { carrierDomains } from '../email/reader.js';
import { previewReport, repreviewReport, applyReport, sampleReport } from '../reports/reportImport.js';
import { prefsFor, savePrefs, EVENT_TYPES, unreadCount } from '../notifications/notificationService.js';
import { storeDocument, readDocument, documentsForPolicy } from '../documents.js';
import { STATUS_LABEL, GROUPS, isStatus } from '../normalization/statuses.js';
import { CANONICAL_FIELDS } from '../carriers/CarrierAdapter.js';
import { submitAccessRequest, listAccessRequests, pendingRequestCount, approveAccessRequest, denyAccessRequest, reissueInvite, describeInvite, completeInvite } from '../auth/access.js';
import { RECONCILED_FIELDS, describeDiscrepancyValue } from '../sync/reconcile.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const loginAttempts = new Map();
const LOGIN_MAX = Number(process.env.LOGIN_RATE_LIMIT) || 20; // per IP per 15 minutes
const publicAttempts = new Map();
/** Simple per-IP limiter for unauthenticated endpoints. */
function limited(req, bucket, max, windowMs) {
  const key = `${bucket}:${req.ip}`;
  const a = publicAttempts.get(key) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > windowMs) { a.n = 0; a.t = Date.now(); }
  a.n++; publicAttempts.set(key, a);
  return a.n > max;
}

export function apiRouter() {
  const r = express.Router();

  // ------------------------------------------------------------ webhooks (raw body, signature-verified)
  r.post('/webhooks/carriers/:code', express.raw({ type: '*/*', limit: '2mb' }), wrap(async (req, res) => {
    try { res.json({ ok: true, stats: await ingestWebhook(req.params.code, req.body, req.headers) }); }
    catch (e) {
      audit({ actor: `webhook:${req.params.code}`, action: 'carrier.webhook', outcome: 'denied', details: { error: e.message }, ip: req.ip });
      res.status(e.code === 'bad_signature' ? 401 : e.status || 400).json({ error: e.code === 'bad_signature' ? 'invalid signature' : 'rejected' });
    }
  }));

  r.use(express.json({ limit: '1mb' }));

  // ------------------------------------------------------------ auth
  r.post('/auth/login', (req, res) => {
    const key = req.ip;
    const a = loginAttempts.get(key) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60_000) { a.n = 0; a.t = Date.now(); }
    if (++a.n > LOGIN_MAX) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
    loginAttempts.set(key, a);
    const out = login({ email: req.body.email, password: req.body.password, ip: req.ip, userAgent: req.headers['user-agent'] }, res);
    res.status(out.ok ? 200 : 401).json(out);
  });
  r.post('/auth/mfa', (req, res) => {
    if (!req.pendingUser) return res.status(401).json({ error: 'Sign in first' });
    return verifyMfa(req, String(req.body.code || '').trim()) ? res.json({ ok: true }) : res.status(401).json({ error: 'Invalid code' });
  });
  // Demo only: shows the current authenticator code for the half-signed-in demo user.
  r.get('/auth/demo-mfa', (req, res) => {
    if (!config.demoMode || !req.pendingUser) return res.status(404).end();
    res.json({ code: totp(decrypt(req.pendingUser.mfa_secret_enc)) });
  });
  // Public: ask for an account. Rate-limited; never reveals whether the email already exists.
  r.post('/auth/request-access', (req, res) => {
    if (limited(req, 'reqaccess', 5, 60 * 60_000)) return res.status(429).json({ error: 'Too many requests. Try again later.' });
    const out = submitAccessRequest(req.body || {}, req.ip);
    if (out.error) return res.status(400).json(out);
    res.json({ ok: true, message: 'Thanks — your request was sent to the agency owner. If it is approved you will get an email with a link to set your password.' });
  });
  r.get('/auth/setup', (req, res) => {
    if (limited(req, 'setup', 30, 15 * 60_000)) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
    const d = describeInvite(String(req.query.token || ''));
    return d ? res.json(d) : res.status(400).json({ error: 'This link is invalid, expired or already used. Ask an administrator for a new one.' });
  });
  r.post('/auth/setup', (req, res) => {
    if (limited(req, 'setup', 30, 15 * 60_000)) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
    const out = completeInvite(String(req.body?.token || ''), String(req.body?.password || ''), req.ip);
    return out.ok ? res.json(out) : res.status(out.status || 400).json({ error: out.error });
  });
  r.post('/auth/logout', (req, res) => { logout(req, res); res.json({ ok: true }); });
  r.get('/auth/me', (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Not signed in', pendingMfa: !!req.pendingUser, sessionExpired: !!req.sessionExpired, demoMode: config.demoMode });
    res.json({
      user: { id: req.user.id, name: req.user.name, email: req.user.email, role: req.user.role, agentId: req.user.agent_id },
      access: describeAccess(req.user), ai: engineStatus(), demoMode: config.demoMode, unread: unreadCount(req.user.id), pendingAccessRequests: can(req.user, 'users.manage') ? pendingRequestCount() : 0, emailsToReview: can(req.user, 'carrier.enter') ? (emailCounts().needs_review || 0) : 0,
      sessionIdleMinutes: config.security.sessionIdleMinutes, statusLabels: STATUS_LABEL, groups: GROUPS, crmName: getSetting('crm_name') || 'CRM',
      carriers: listCarriers().map((c) => ({ id: c.id, code: c.code, name: c.name, manual: c.integration_type === 'manual_entry' })), portalCheckDays: getSettingInt('portal_check_days'),
    });
  });

  r.use(requireAuth);

  // ------------------------------------------------------------ dashboard & reporting
  r.get('/dashboard', requirePerm('policies.read'), (req, res) => {
    const f = { range: req.query.range || 'this_month', from: req.query.from, to: req.query.to, agentId: req.query.agentId || undefined, carrierId: req.query.carrierId || undefined };
    if (f.agentId && !can(req.user, 'dashboard.filter_agents') && f.agentId !== req.user.agent_id) return res.status(403).json({ error: 'Not permitted' });
    res.json({
      overview: Q.overview(req.user, f), byAgent: Q.productionBy(req.user, 'agent', f), byCarrier: Q.productionBy(req.user, 'carrier', f),
      agents: Q.visibleAgents(req.user), carriers: listCarriers().map((c) => ({ id: c.id, name: c.name })),
    });
  });

  r.get('/policies', requirePerm('policies.read'), (req, res) => {
    const q = req.query;
    const list = (v) => (v ? String(v).split(',').filter(Boolean) : undefined);
    const f = {
      group: q.group, statuses: list(q.status), agentIds: list(q.agentId), carrierIds: list(q.carrierId), q: q.q,
      pendingMoreThanDays: q.pendingMoreThanDays ? Number(q.pendingMoreThanDays) : undefined,
      portalCheckDays: q.portalDue ? getSettingInt('portal_check_days') : undefined,
      paymentStatus: q.payment || undefined,
      hasOutstandingRequirements: q.hasReq === '1', notUpdatedDays: q.notUpdated ? Number(q.notUpdated) : undefined,
      hasDiscrepancy: q.hasDiscrepancy === '1', needsReview: q.needsReview === '1', sort: q.sort, limit: q.limit || 500,
      submittedRange: q.range && q.dateField === 'submitted' ? { range: q.range, from: q.from, to: q.to } : undefined,
      statusRange: q.range && (q.dateField || 'status') === 'status' ? { range: q.range, from: q.from, to: q.to } : undefined,
      issuedRange: q.range && q.dateField === 'issued' ? { range: q.range, from: q.from, to: q.to } : undefined,
    };
    if (f.agentIds?.some((a) => !canSeeAgent(req.user, a))) return res.status(403).json({ error: 'Not permitted for that agent' });
    const out = Q.searchPolicies(req.user, f);
    // Free-text lookups can target a specific person, so they are logged (term kept only as a length to avoid copying PII into the log).
    if (f.q) audit({ user: req.user, action: 'policy.search', ip: req.ip, details: { termLength: String(f.q).length, kind: /@/.test(f.q) ? 'email' : /\d{7,}/.test(String(f.q).replace(/\D/g, '')) ? 'phone' : 'text', results: out.total } });
    res.json(out);
  });

  r.get('/policies/:id', requirePerm('policies.read'), (req, res) => {
    const d = Q.getPolicyDetail(req.user, req.params.id, { includeContact: req.query.contact === '1' });
    if (!d) {
      audit({ user: req.user, action: 'policy.view', resourceType: 'policy', resourceId: req.params.id, outcome: 'denied', ip: req.ip });
      return res.status(404).json({ error: 'Not found' });
    }
    audit({ user: req.user, action: req.query.contact === '1' ? 'policy.view_contact' : 'policy.view', resourceType: 'policy', resourceId: d.id, ip: req.ip });
    res.json({ ...d, crmUrl: crmRecordUrl(d.crmRecordId), crmChanges: crmChangeHistory(d.id), documents: documentsForPolicy(d.id),
      discrepancies: d.discrepancies.map((x) => ({ ...x, fieldLabel: RECONCILED_FIELDS[x.field], crmDisplay: describeDiscrepancyValue(x.field, x.crm_value), carrierDisplay: describeDiscrepancyValue(x.field, x.carrier_value) })),
      permissions: { crmWrite: can(req.user, 'crm.write'), resolve: can(req.user, 'discrepancies.resolve'), sync: can(req.user, 'sync.run'), upload: can(req.user, 'documents.upload'), portalEntry: can(req.user, 'carrier.enter') && d.integrationType === 'manual_entry' } });
  });

  r.post('/policies/:id/refresh', requirePerm('sync.run'), wrap(async (req, res) => {
    const d = Q.getPolicyDetail(req.user, req.params.id);
    if (!d) return res.status(404).json({ error: 'Not found' });
    const c = getCarrier(d.carrierCode);
    if (!adapterFor(c).supportsPull) return res.status(400).json({ error: `${c.name} has no pull integration — upload the carrier report or correspondence instead.` });
    const stats = await syncCarrier(c.id, { trigger: 'manual', full: true });
    audit({ user: req.user, action: 'policy.refresh', resourceType: 'policy', resourceId: d.id, details: stats });
    res.json({ ok: true, stats });
  }));

  r.post('/policies/:id/propose-crm-update', requirePerm('crm.write'), (req, res) => {
    const out = runTool(req.user, 'propose_crm_update', { policy_id: req.params.id });
    if (out.model.error || out.model.message) return res.status(400).json({ error: out.model.error || out.model.message });
    res.json(out.display[0].action);
  });

  // ------------------------------------------------------------ carrier portal check-ins (no API connected)
  r.post('/policies/:id/carrier-entry', requirePerm('carrier.enter'), wrap(async (req, res) => {
    const d = Q.getPolicyDetail(req.user, req.params.id);
    if (!d) return res.status(404).json({ error: 'Not found' });
    const { entry, error } = validatePortalEntry(req.body || {});
    if (error) return res.status(400).json({ error });
    const stats = await ingestPortalEntry(d.id, entry, { enteredBy: req.user.name });
    audit({ user: req.user, action: 'carrier.portal_entry', resourceType: 'policy', resourceId: d.id, ip: req.ip,
      details: { carrier: d.carrierCode, fields: Object.keys(entry), stdStatus: entry.stdStatus, statusRaw: entry.statusRaw } });
    res.json({ ok: true, stats });
  }));
  // ------------------------------------------------------------ carrier report uploads
  r.post('/reports/preview', requirePerm('carrier.enter'), express.raw({ type: '*/*', limit: '10mb' }), wrap(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Choose the report file.' });
    const out = await previewReport({ carrierId: String(req.headers['x-carrier-id'] || ''), buffer: req.body, filename: String(req.headers['x-filename'] || 'report.csv').slice(0, 200) }, req.user);
    return out.error ? res.status(out.status).json({ error: out.error }) : res.json(out);
  }));
  r.post('/reports/:token/preview', requirePerm('carrier.enter'), (req, res) => {
    const out = repreviewReport(req.params.token, req.body || {}, req.user);
    return out.error ? res.status(out.status).json({ error: out.error }) : res.json(out);
  });
  r.post('/reports/:token/apply', requirePerm('carrier.enter'), wrap(async (req, res) => {
    const out = await applyReport(req.params.token, req.body || {}, req.user);
    return out.error ? res.status(out.status).json({ error: out.error }) : res.json(out);
  }));
  r.get('/reports/sample/:carrierId', requirePerm('carrier.enter'), (req, res) => {
    if (!config.demoMode || !getCarrier(req.params.carrierId)) return res.status(404).json({ error: 'Not found' });
    const { filename, csv } = sampleReport(req.params.carrierId);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.type('text/csv').send(csv);
  });

  // ------------------------------------------------------------ carrier emails
  r.get('/emails', requirePerm('carrier.enter'), (req, res) => {
    const outcome = ['needs_review', 'applied', 'confirmed', 'dismissed', 'no_update'].includes(req.query.outcome) ? req.query.outcome : null;
    const m = mailboxInfo();
    res.json({ emails: listEmails({ outcome }), counts: emailCounts(), canManage: can(req.user, 'integrations.manage'),
      mailbox: { connected: !!(m.host && m.hasPassword), enabled: m.enabled, user: m.user, lastCheck: m.lastCheck, everyMinutes: m.everyMinutes }, demoMode: config.demoMode });
  });
  r.get('/emails/:id/body', requirePerm('carrier.enter'), (req, res) => {
    const body = getEmailBody(Number(req.params.id));
    if (body == null) return res.status(404).json({ error: 'Not found' });
    audit({ user: req.user, action: 'carrier_email.view', resourceType: 'carrier_email', resourceId: req.params.id, ip: req.ip });
    res.json({ body });
  });
  r.post('/emails/import', requirePerm('carrier.enter'), express.raw({ type: ['message/rfc822', 'application/octet-stream', 'text/plain'], limit: '5mb' }), wrap(async (req, res) => {
    let parsed;
    if (Buffer.isBuffer(req.body) && req.body.length) parsed = await parseRaw(req.body);
    else if (req.body?.pasted && String(req.body.pasted).trim().length > 20) parsed = parsePasted(req.body.pasted);
    else return res.status(400).json({ error: 'Paste the whole email (at least a few lines), or upload a .eml file.' });
    const out = await processEmail(parsed, { intake: Buffer.isBuffer(req.body) ? 'upload' : 'paste', user: req.user });
    if (out.error) return res.status(400).json(out);
    res.json(out);
  }));
  r.post('/emails/:id/confirm', requirePerm('carrier.enter'), wrap(async (req, res) => {
    if (req.body?.policyId && !Q.getPolicyDetail(req.user, req.body.policyId)) return res.status(404).json({ error: 'Policy not found' });
    const out = await confirmEmail(Number(req.params.id), req.body || {}, req.user);
    return out.ok ? res.json(out) : res.status(out.status).json({ error: out.error });
  }));
  r.post('/emails/:id/dismiss', requirePerm('carrier.enter'), (req, res) => {
    const out = dismissEmail(Number(req.params.id), req.body || {}, req.user);
    return out.ok ? res.json(out) : res.status(out.status).json({ error: out.error });
  });
  r.get('/integrations/mailbox', requirePerm('integrations.manage'), (_req, res) => res.json({ ...mailboxInfo(),
    domains: all('SELECT id, code, name, settings_json FROM carriers ORDER BY name').map((c) => ({ id: c.id, code: c.code, name: c.name, domains: carrierDomains(c) })) }));
  r.put('/integrations/mailbox', requirePerm('integrations.manage'), (req, res) => {
    const out = saveMailbox(req.body || {}, req.user);
    return out.ok ? res.json(out) : res.status(out.status).json({ error: out.error });
  });
  r.post('/integrations/mailbox/check', requirePerm('sync.run'), wrap(async (req, res) => {
    if (limited(req, 'mailcheck', 20, 15 * 60_000)) return res.status(429).json({ error: 'Too many checks. Wait a few minutes.' });
    res.json(await checkMailbox({ trigger: 'manual', user: req.user }));
  }));
  r.put('/integrations/carriers/:id/email-domains', requirePerm('integrations.manage'), (req, res) => {
    const c = getCarrier(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    const domains = [...new Set(String(req.body?.domains || '').toLowerCase().split(/[\s,;]+/).map((d) => d.replace(/^.*@/, '').trim()).filter(Boolean))];
    if (domains.length > 10 || domains.some((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))) return res.status(400).json({ error: 'Enter sender domains like americo.com, separated by commas (up to 10).' });
    const settings = { ...JSON.parse(c.settings_json || '{}'), emailDomains: domains };
    run('UPDATE carriers SET settings_json = ? WHERE id = ?', [JSON.stringify(settings), c.id]);
    audit({ user: req.user, action: 'carrier.email_domains', resourceType: 'carrier', resourceId: c.code, details: { domains } });
    res.json({ ok: true, domains });
  });
  r.get('/portal-checks', requirePerm('policies.read'), (req, res) => res.json(Q.portalChecksDue(req.user, { days: req.query.days ? Number(req.query.days) : undefined })));

  r.get('/problems', requirePerm('policies.read'), (req, res) => res.json(Q.problemApplications(req.user, { kind: req.query.kind || 'all', range: req.query.range, agentId: req.query.agentId || undefined })));
  r.get('/clients', requirePerm('policies.read'), (req, res) => res.json(Q.searchClients(req.user, req.query.q)));

  r.get('/discrepancies', requirePerm('policies.read'), (req, res) => res.json(Q.listDiscrepancies(req.user, { status: req.query.status || 'open' })
    .map((d) => ({ ...d, fieldLabel: RECONCILED_FIELDS[d.field], crmDisplay: describeDiscrepancyValue(d.field, d.crm_value), carrierDisplay: describeDiscrepancyValue(d.field, d.carrier_value) }))));
  r.post('/discrepancies/:id/resolve', requirePerm('discrepancies.resolve'), (req, res) => {
    const d = get('SELECT * FROM discrepancies WHERE id = ?', [req.params.id]);
    if (!d || !Q.getPolicyDetail(req.user, d.policy_id)) return res.status(404).json({ error: 'Not found' });
    const resolution = { crm_correct: 'resolved_crm_correct', dismissed: 'dismissed' }[req.body.resolution];
    if (!resolution) return res.status(400).json({ error: 'resolution must be crm_correct or dismissed (to change the CRM, use the CRM update action)' });
    if (!String(req.body.note || '').trim()) return res.status(400).json({ error: 'A note explaining the decision is required' });
    run('UPDATE discrepancies SET status=?, resolved_by=?, resolved_at=datetime(\'now\'), resolution_note=? WHERE id=?', [resolution, req.user.id, String(req.body.note).slice(0, 500), d.id]);
    audit({ user: req.user, action: 'discrepancy.resolve', resourceType: 'discrepancy', resourceId: d.id, details: { resolution, note: req.body.note } });
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ AI chat
  r.post('/chat', requirePerm('policies.read'), wrap(async (req, res) => res.json(await chat(req.user, { conversationId: req.body.conversationId, message: req.body.message }))));
  r.get('/chat', (req, res) => res.json(all('SELECT id, engine, created_at, updated_at, transcript_json FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 20', [req.user.id])
    .map((c) => { const t = JSON.parse(c.transcript_json); return { id: c.id, updated_at: c.updated_at, title: t.find((m) => m.role === 'user')?.text?.slice(0, 80) || 'New conversation', turns: t.length }; })));
  r.get('/chat/:id', (req, res) => {
    const c = get('SELECT * FROM conversations WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    return c ? res.json({ id: c.id, transcript: JSON.parse(c.transcript_json) }) : res.status(404).json({ error: 'Not found' });
  });
  r.post('/actions/:id', requirePerm('crm.write'), wrap(async (req, res) => res.json(await decidePendingAction(req.user, req.params.id, req.body.decision === 'confirm' ? 'confirm' : 'reject'))));

  // ------------------------------------------------------------ notifications
  r.get('/notifications', (req, res) => res.json({
    items: all('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 200', [req.user.id]),
    unread: unreadCount(req.user.id),
  }));
  r.post('/notifications/read', (req, res) => {
    if (req.body.all) run(`UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL`, [req.user.id]);
    else for (const id of req.body.ids || []) run(`UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND id = ?`, [req.user.id, id]);
    res.json({ unread: unreadCount(req.user.id) });
  });
  r.get('/notifications/prefs', (req, res) => res.json({ events: EVENT_TYPES, prefs: prefsFor(req.user), channels: { email: !!config.email.smtpUrl, sms: config.sms.provider === 'twilio' }, hasPhone: !!req.user.phone_enc }));
  r.put('/notifications/prefs', (req, res) => { savePrefs(req.user.id, req.body.prefs || {}); audit({ user: req.user, action: 'notifications.prefs_update' }); res.json({ prefs: prefsFor(req.user) }); });
  r.put('/me/phone', (req, res) => {
    const p = String(req.body.phone || '').replace(/[^\d+]/g, '');
    if (p && !/^\+?\d{10,15}$/.test(p)) return res.status(400).json({ error: 'Enter a valid phone number' });
    run('UPDATE users SET phone_enc = ? WHERE id = ?', [p ? encrypt(p) : null, req.user.id]);
    audit({ user: req.user, action: 'user.phone_update' });
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ integrations
  r.get('/integrations', requirePerm('policies.read'), (req, res) => {
    const due = Object.fromEntries(Q.portalChecksDue(req.user).groups.map((g) => [g.carrierCode, g.rows.length]));
    const carriers = listCarriers().map((c) => {
      let a = null; try { a = adapterFor(c); } catch { /* */ }
      return { id: c.id, code: c.code, name: c.name, integrationType: c.integration_type, enabled: !!c.enabled, accessStatus: c.access_status, accessNotes: c.access_notes,
        pollMinutes: c.poll_minutes, webhooks: !!c.supports_webhooks, autoUpdateCrm: !!c.auto_update_crm, credentialRef: c.credential_ref, lastSyncAt: c.last_sync_at,
        lastSyncStatus: c.last_sync_status, lastSyncMessage: c.last_sync_message, supportsPull: a?.supportsPull, supportsUpload: a?.supportsUpload,
        policies: get('SELECT COUNT(*) n FROM policies WHERE carrier_id = ?', [c.id]).n,
        lastCheckIn: get('SELECT MAX(last_carrier_sync) t FROM policies WHERE carrier_id = ?', [c.id]).t, dueForCheck: due[c.code] || 0 };
    });
    res.json({
      carriers, fields: CANONICAL_FIELDS, matrix: capabilityMatrix(),
      crm: { name: getSetting('crm_name'), connection: can(req.user, 'integrations.manage') ? connectionInfo() : { mode: crmMode() }, lastSync: get(`SELECT * FROM sync_runs WHERE source = 'crm' ORDER BY id DESC LIMIT 1`) },
      runs: all('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 30'),
      unmatched: get(`SELECT COUNT(*) n FROM unmatched_carrier_records WHERE status = 'open'`).n,
      secrets: can(req.user, 'integrations.manage') ? listSecrets() : null,
      canManage: can(req.user, 'integrations.manage'), canSync: can(req.user, 'sync.run'), demoMode: config.demoMode,
    });
  });
  r.get('/integrations/unmatched', requirePerm('sync.run'), (req, res) => res.json(all(`SELECT u.*, c.name AS carrier FROM unmatched_carrier_records u JOIN carriers c ON c.id = u.carrier_id WHERE u.status = 'open' ORDER BY detected_at DESC`)
    .map((u) => ({ ...u, payload: undefined, payload_json: undefined, status_raw: JSON.parse(u.payload_json).statusRaw }))));
  r.post('/integrations/carriers/:id/sync', requirePerm('sync.run'), wrap(async (req, res) => {
    try { const stats = await syncCarrier(req.params.id, { trigger: 'manual', full: !!req.body.full }); audit({ user: req.user, action: 'carrier.sync_manual', resourceId: req.params.id, details: stats }); res.json({ ok: true, stats }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  }));
  r.post('/integrations/carriers/:id/upload', requirePerm('sync.run'), express.raw({ type: '*/*', limit: '10mb' }), wrap(async (req, res) => {
    const filename = String(req.headers['x-filename'] || 'report.csv').slice(0, 200);
    try { res.json({ ok: true, stats: await ingestUpload(req.params.id, req.body, filename, req.user) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  }));
  r.post('/integrations/carriers/:id/health', requirePerm('integrations.manage'), wrap(async (req, res) => res.json(await adapterFor(getCarrier(req.params.id)).healthCheck())));
  r.patch('/integrations/carriers/:id', requirePerm('integrations.manage'), (req, res) => {
    const c = getCarrier(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    const b = req.body;
    const next = {
      enabled: b.enabled !== undefined ? (b.enabled ? 1 : 0) : c.enabled,
      poll_minutes: b.pollMinutes !== undefined ? Math.max(0, Math.min(10080, Number(b.pollMinutes) || 0)) : c.poll_minutes,
      auto_update_crm: b.autoUpdateCrm !== undefined ? (b.autoUpdateCrm ? 1 : 0) : c.auto_update_crm,
      access_status: ['approved', 'pending_approval', 'not_permitted', 'not_requested'].includes(b.accessStatus) ? b.accessStatus : c.access_status,
      access_notes: b.accessNotes !== undefined ? String(b.accessNotes).slice(0, 1000) : c.access_notes,
    };
    if (next.enabled && next.access_status !== 'approved') return res.status(400).json({ error: 'A carrier integration can only be enabled once the carrier has approved access.' });
    run('UPDATE carriers SET enabled=@enabled, poll_minutes=@poll_minutes, auto_update_crm=@auto_update_crm, access_status=@access_status, access_notes=@access_notes WHERE id=@id', { ...next, id: c.id });
    audit({ user: req.user, action: 'carrier.config_update', resourceType: 'carrier', resourceId: c.code, details: { before: { enabled: c.enabled, poll: c.poll_minutes, auto: c.auto_update_crm, access: c.access_status }, after: next } });
    res.json({ ok: true });
  });
  r.post('/integrations/crm/sync', requirePerm('sync.run'), wrap(async (req, res) => {
    try { res.json({ ok: true, stats: await syncFromCrm({ trigger: 'manual', full: !!req.body.full }) }); } catch (e) { res.status(400).json({ error: e.message }); }
  }));
  r.get('/integrations/crm/connection', requirePerm('integrations.manage'), (_req, res) => res.json(connectionInfo()));
  r.put('/integrations/crm/connection', requirePerm('integrations.manage'), (req, res) => {
    const out = saveConnection(req.body || {}, req.user);
    if (out.error) return res.status(out.status).json({ error: out.error });
    resetCrmAdapter();
    res.json(out);
  });
  r.post('/integrations/crm/test', requirePerm('integrations.manage'), wrap(async (req, res) => {
    if (limited(req, 'crmtest', 20, 15 * 60_000)) return res.status(429).json({ error: 'Too many tests. Wait a few minutes.' });
    res.json(await testConnection(req.user));
  }));
  r.get('/integrations/crm/describe', requirePerm('integrations.manage'), wrap(async (_req, res) => res.json(await describeCrm())));
  r.put('/integrations/secrets/:name', requirePerm('integrations.manage'), (req, res) => {
    if (!req.body.value) return res.status(400).json({ error: 'value required' });
    putSecret(req.params.name, String(req.body.value), req.user.email);
    if (req.params.name.startsWith('crm.')) resetCrmAdapter();
    audit({ user: req.user, action: 'secret.rotate', resourceType: 'secret', resourceId: req.params.name }); // value never logged
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ documents
  r.post('/documents', requirePerm('documents.upload'), express.raw({ type: '*/*', limit: '10mb' }), (req, res) => {
    if (req.query.policyId && !Q.getPolicyDetail(req.user, req.query.policyId)) return res.status(404).json({ error: 'Policy not found' });
    res.json(storeDocument({ buffer: req.body, filename: String(req.headers['x-filename'] || 'document.txt'), mime: req.headers['content-type'], policyId: req.query.policyId, carrierId: req.query.carrierId, user: req.user }));
  });
  r.get('/documents/:id', requirePerm('policies.read'), (req, res) => {
    const d = readDocument(req.user, req.params.id);
    if (!d) return res.status(404).json({ error: 'Not found' });
    res.setHeader('Content-Disposition', `attachment; filename="${d.meta.filename.replace(/[^\w.-]/g, '_')}"`);
    res.type('application/octet-stream').send(d.buffer);
  });

  // ------------------------------------------------------------ demo helpers
  if (config.demoMode) {
    // (no demo-only mutation routes: sandbox data loads at first boot)
  }

  // ------------------------------------------------------------ administration
  r.get('/admin/users', requirePerm('users.manage'), (_req, res) => res.json({
    roles: ROLES,
    users: all('SELECT id, email, name, role, agent_id, active, mfa_enabled, last_login_at, locked_until FROM users ORDER BY role, name')
      .map((u) => ({ ...u, grants: all('SELECT grant_key FROM user_grants WHERE user_id = ?', [u.id]).map((g) => g.grant_key) })),
    agents: all('SELECT id, name FROM agents ORDER BY name'),
  }));
  r.post('/admin/users', requirePerm('users.manage'), (req, res) => {
    const { email, name, role, agentId, password } = req.body;
    if (!ROLES[role]) return res.status(400).json({ error: 'Invalid role' });
    if (role === 'owner' && req.user.role !== 'owner') return res.status(403).json({ error: 'Only an owner can create an owner' });
    const pe = passwordPolicyError(password); if (pe) return res.status(400).json({ error: pe });
    if (get('SELECT 1 x FROM users WHERE lower(email) = lower(?)', [email])) return res.status(409).json({ error: 'Email already exists' });
    const id = `USR-${Date.now().toString(36).toUpperCase()}`;
    run('INSERT INTO users(id,email,name,role,agent_id,password_hash,mfa_secret_enc,mfa_enabled) VALUES(?,?,?,?,?,?,?,0)', [id, email, name, role, agentId || null, hashPassword(password), encrypt(newTotpSecret())]);
    audit({ user: req.user, action: 'user.create', resourceType: 'user', resourceId: id, details: { email, role, agentId } });
    res.json({ id });
  });
  r.patch('/admin/users/:id', requirePerm('users.manage'), (req, res) => {
    const u = get('SELECT * FROM users WHERE id = ?', [req.params.id]);
    if (!u) return res.status(404).json({ error: 'Not found' });
    if ((u.role === 'owner' || req.body.role === 'owner') && req.user.role !== 'owner') return res.status(403).json({ error: 'Only an owner can change an owner account' });
    const role = req.body.role && ROLES[req.body.role] ? req.body.role : u.role;
    const active = req.body.active !== undefined ? (req.body.active ? 1 : 0) : u.active;
    run('UPDATE users SET role=?, active=?, agent_id=? WHERE id=?', [role, active, req.body.agentId !== undefined ? req.body.agentId || null : u.agent_id, u.id]);
    if (!active || role !== u.role) revokeUserSessions(u.id);
    if (req.body.unlock) run('UPDATE users SET locked_until = NULL, failed_logins = 0 WHERE id = ?', [u.id]);
    if (req.body.resetMfa) { run('UPDATE users SET mfa_enabled = 0, mfa_secret_enc = ? WHERE id = ?', [encrypt(newTotpSecret()), u.id]); revokeUserSessions(u.id); }
    audit({ user: req.user, action: 'user.update', resourceType: 'user', resourceId: u.id, details: { role: [u.role, role], active: [u.active, active], unlock: !!req.body.unlock, resetMfa: !!req.body.resetMfa } });
    res.json({ ok: true });
  });
  r.get('/admin/access-requests', requirePerm('users.manage'), (_req, res) => res.json({
    requests: listAccessRequests(), roles: ROLES, agents: all(`SELECT a.id, a.name, (SELECT COUNT(*) FROM users u WHERE u.agent_id = a.id AND u.active = 1) AS has_login FROM agents a ORDER BY a.name`) }));
  const decided = (out, res) => (out.ok ? res.json(out) : res.status(out.status || 400).json({ error: out.error }));
  r.post('/admin/access-requests/:id/approve', requirePerm('users.manage'), (req, res) => decided(approveAccessRequest(Number(req.params.id), req.body || {}, req.user), res));
  r.post('/admin/access-requests/:id/deny', requirePerm('users.manage'), (req, res) => decided(denyAccessRequest(Number(req.params.id), req.body || {}, req.user), res));
  r.post('/admin/users/:id/invite', requirePerm('users.manage'), (req, res) => decided(reissueInvite(req.params.id, req.user), res));
  r.post('/admin/users/:id/grants', requirePerm('users.manage'), (req, res) => {
    const g = String(req.body.grant || '');
    if (!/^(scope:(agency|team)|view_agent:AGT-[\w-]+|perm:[a-z_.]+)$/.test(g)) return res.status(400).json({ error: 'Invalid grant' });
    if (req.body.remove) run('DELETE FROM user_grants WHERE user_id = ? AND grant_key = ?', [req.params.id, g]);
    else run('INSERT OR IGNORE INTO user_grants(user_id,grant_key,granted_by) VALUES(?,?,?)', [req.params.id, g, req.user.id]);
    revokeUserSessions(req.params.id);
    audit({ user: req.user, action: req.body.remove ? 'grant.remove' : 'grant.add', resourceType: 'user', resourceId: req.params.id, details: { grant: g } });
    res.json({ ok: true });
  });
  r.get('/admin/audit', requirePerm('audit.read'), (req, res) => {
    const params = [];
    let where = 'WHERE 1=1';
    if (req.query.action) { where += ' AND action LIKE ?'; params.push(`%${req.query.action}%`); }
    if (req.query.actor) { where += ' AND actor LIKE ?'; params.push(`%${req.query.actor}%`); }
    if (req.query.outcome) { where += ' AND outcome = ?'; params.push(req.query.outcome); }
    res.json(all(`SELECT id, ts, actor, action, resource_type, resource_id, outcome, details, ip FROM audit_log ${where} ORDER BY id DESC LIMIT ${Math.min(Number(req.query.limit) || 300, 2000)}`, params));
  });
  r.get('/admin/audit/verify', requirePerm('audit.read'), (_req, res) => res.json(verifyAuditChain()));
  r.get('/admin/sessions', requirePerm('users.manage'), (_req, res) => res.json(activeSessions()));
  r.get('/admin/settings', requirePerm('settings.manage'), (_req, res) => res.json(Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((k) => [k, getSetting(k)]))));
  r.put('/admin/settings', requirePerm('settings.manage'), (req, res) => {
    const changed = {};
    for (const [k, v] of Object.entries(req.body || {})) {
      if (!(k in DEFAULT_SETTINGS)) continue;
      const n = parseInt(v, 10);
      if (!Number.isFinite(n) || n < 1 || n > 10000) return res.status(400).json({ error: `${k} must be 1-10000` });
      if (k === 'digest_hour_utc' && n > 23) return res.status(400).json({ error: 'The hour must be 1 to 23 (UTC).' });
      changed[k] = [getSetting(k), String(n)];
      setSetting(k, n);
    }
    audit({ user: req.user, action: 'settings.update', details: changed });
    res.json({ ok: true });
  });

  return r;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const REQ_STATUSES = ['outstanding', 'received', 'waived', 'in_review'];
const DECISIONS = ['declined', 'postponed', 'rated', 'approved_as_applied', 'withdrawn', 'closed_incomplete', 'not_taken', 'canceled'];
/** Validates a CSR's portal entry. Only fields that were filled in are kept; text is stored verbatim. */
export function validatePortalEntry(b) {
  const e = {};
  const text = (k, max = 1000) => { if (b[k] != null && String(b[k]).trim() !== '') e[k] = String(b[k]).trim().slice(0, max); };
  const date = (k) => { if (b[k]) { if (!DATE.test(b[k])) throw new Error(`${k} must be YYYY-MM-DD`); e[k] = b[k]; } };
  try {
    text('statusRaw', 200);
    if (!e.statusRaw) return { error: 'Copy the status exactly as the carrier portal shows it.' };
    if (!isStatus(b.stdStatus) || b.stdStatus === 'UNMAPPED') return { error: 'Choose the standard status that matches the portal.' };
    e.stdStatus = b.stdStatus;
    for (const k of ['policyNumber', 'applicationNumber', 'underwritingClass', 'underwritingStatus', 'productName']) text(k, 100);
    for (const k of ['decisionReason', 'cancellationReason', 'withdrawalReason', 'actionRequired']) text(k);
    for (const k of ['statusDate', 'issueDate', 'effectiveDate', 'deliveryDate', 'paidToDate']) date(k);
    if (b.premiumStatus) { if (!['current', 'grace_period', 'past_due', 'lapsed'].includes(b.premiumStatus)) throw new Error('Premium status must be current, grace_period, past_due or lapsed'); e.premiumStatus = b.premiumStatus; }
    if (b.decisionType) { if (!DECISIONS.includes(b.decisionType)) throw new Error('Unknown decision type'); e.decisionType = b.decisionType; }
    if (b.firstPremium?.status) {
      if (!['received', 'not_received'].includes(b.firstPremium.status)) throw new Error('First premium must be received or not_received');
      if (b.firstPremium.date && !DATE.test(b.firstPremium.date)) throw new Error('Premium date must be YYYY-MM-DD');
      const amt = b.firstPremium.amount === '' || b.firstPremium.amount == null ? null : Number(b.firstPremium.amount);
      if (amt != null && !(amt >= 0 && amt < 1e7)) throw new Error('Premium amount is not valid');
      e.firstPremium = { status: b.firstPremium.status, date: b.firstPremium.date || null, amount: amt };
    }
    if (Array.isArray(b.requirements)) {
      e.requirements = b.requirements.filter((r) => r && String(r.description || '').trim()).slice(0, 30).map((r) => {
        if (!REQ_STATUSES.includes(r.status)) throw new Error(`Requirement status must be one of ${REQ_STATUSES.join(', ')}`);
        for (const k of ['orderedDate', 'receivedDate']) if (r[k] && !DATE.test(r[k])) throw new Error('Requirement dates must be YYYY-MM-DD');
        return { description: String(r.description).trim().slice(0, 300), status: r.status, responsible: r.responsible ? String(r.responsible).slice(0, 40) : null,
          category: r.category || undefined, orderedDate: r.orderedDate || null, receivedDate: r.receivedDate || (r.status === 'received' ? new Date().toISOString().slice(0, 10) : null) };
      });
    }
  } catch (err) { return { error: err.message }; }
  return { entry: e };
}

