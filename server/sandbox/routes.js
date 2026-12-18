// Mock external systems for demo/testing ONLY (mounted when DEMO_MODE is on):
// a stand-in CRM REST API used until the agency's PolicyTek API is connected,
// so the CRM adapter, sync and verified write-back are exercised end to end.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { SANDBOX_DIR } from './generate.js';

const load = (f) => JSON.parse(fs.readFileSync(path.join(SANDBOX_DIR, f), 'utf8'));
const save = (f, d) => fs.writeFileSync(path.join(SANDBOX_DIR, f), JSON.stringify(d, null, 1));
const creds = () => load('credentials.json');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function sandboxRouter() {
  const r = express.Router();
  r.use(express.json());

  // ------------------------------------------------------------ sandbox CRM
  const crmAuth = (req, res, next) => (req.headers.authorization === `Bearer ${creds().crmToken}` ? next() : res.status(401).json({ error: 'invalid token' }));
  r.get('/crm/api/v1/meta', crmAuth, (_req, res) => res.json({
    product: 'PolicyTek stand-in (sandbox)', apiVersion: 'v1', auth: 'Bearer token (per integration user)',
    permissions: ['opportunities:read', 'opportunities:write', 'contacts:read'],
    objects: { opportunities: { pagination: 'page/next', incremental: 'updated_since (ISO 8601)', fields: ['carrier', 'carrier_code', 'product', 'policy_no', 'app_no', 'stage', 'face', 'annual_premium', 'submitted_on', 'issued_on', 'effective_on', 'carrier_status', 'carrier_status_note', 'carrier_last_update', 'notes'],
      stages: ['Lead', 'App Started', 'Submitted', 'Underwriting', 'Reqs Out', 'Approved', 'Issued', 'Issued - Unpaid', 'Placed/Paid', 'Declined', 'Withdrawn', 'Cancelled', 'NTO'] },
    contacts: { fields: ['first_name', 'last_name', 'email', 'phone', 'dob', 'state'] } },
    rateLimit: '600 requests/minute', webhooks: false,
  }));
  r.get('/crm/api/v1/opportunities', crmAuth, (req, res) => {
    let rows = load('crm.json').opportunities;
    if (req.query.updated_since) rows = rows.filter((o) => o.updated_at > req.query.updated_since);
    const page = Number(req.query.page || 1), size = 50;
    res.json({ results: rows.slice((page - 1) * size, page * size), next: page * size < rows.length ? page + 1 : null });
  });
  r.get('/crm/api/v1/opportunities/:id', crmAuth, (req, res) => {
    const o = load('crm.json').opportunities.find((x) => x.id === req.params.id);
    return o ? res.json(o) : res.status(404).json({ error: 'not found' });
  });
  r.patch('/crm/api/v1/opportunities/:id', crmAuth, (req, res) => {
    const db = load('crm.json');
    const o = db.opportunities.find((x) => x.id === req.params.id);
    if (!o) return res.status(404).json({ error: 'not found' });
    Object.assign(o.fields, req.body.fields || {});
    o.updated_at = new Date().toISOString();
    save('crm.json', db);
    res.json(o);
  });
  // Human-facing CRM record page (what "Open in CRM" links to in the demo).
  r.get('/crm/records/:id', (req, res) => {
    const o = load('crm.json').opportunities.find((x) => x.id === req.params.id);
    if (!o) return res.status(404).send('Not found');
    const f = o.fields;
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'").send(`<!doctype html><meta charset=utf-8><title>CRM sandbox — ${esc(o.contact.first_name)} ${esc(o.contact.last_name)}</title>
      <body style="font:14px system-ui;margin:0;background:#f2f2f2"><div style="background:#333;color:#fff;padding:12px 20px;font-weight:600">CRM sandbox <span style="opacity:.75;font-weight:400">— stand-in for PolicyTek until its API is connected; not the real PolicyTek</span></div>
      <div style="max-width:760px;margin:24px auto;background:#fff;border:1px solid #ddd;border-radius:8px;padding:24px">
      <h2 style="margin-top:0">${esc(o.contact.first_name)} ${esc(o.contact.last_name)} <small style="color:#777">${esc(o.id)}</small></h2>
      <table style="border-collapse:collapse;width:100%">${Object.entries({ Owner: o.owner.name, ...f, 'Last modified': o.updated_at }).map(([k, v]) => `<tr><th style="text-align:left;padding:6px;border-bottom:1px solid #eee;width:40%;color:#555">${esc(k)}</th><td style="padding:6px;border-bottom:1px solid #eee">${esc(v ?? '')}</td></tr>`).join('')}</table></div>`);
  });

  return r;
}
