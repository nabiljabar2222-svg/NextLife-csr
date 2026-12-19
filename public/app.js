// Agency AI CSR — single-page front end (no build step, CSP-safe: no inline handlers).
const $ = (sel, el = document) => el.querySelector(sel);
const app = $('#app');
const state = { me: null, conv: { id: null, messages: [] }, pollTimer: null };

// ------------------------------------------------------------------ helpers
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => (n == null ? '—' : '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: 0 }));
const num = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
const fmtDate = (v) => {
  if (!v) return '—';
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s.includes('T') || s.endsWith('Z') ? s : s.replace(' ', 'T') + 'Z');
  return isNaN(d) ? s : d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const fmtDay = (v) => {
  if (!v) return '—';
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return isNaN(d) ? s : d.toISOString().slice(0, 10);
};
const ago = (v) => {
  if (!v) return '';
  const d = new Date(String(v).includes('T') ? v : String(v).replace(' ', 'T') + 'Z');
  const m = Math.round((Date.now() - d) / 60000);
  if (m < 1) return 'just now'; if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};
const carrierName = (code) => state.me?.carriers?.find((c) => c.code === code)?.name || code;
const srcLabel = (s) => {
  if (!s) return 'unknown source';
  let m = /^carrier:(\w+) portal — entered by (.+)$/.exec(s);
  if (m) return `${carrierName(m[1])} portal · entered by ${m[2]}`;
  m = /^carrier:(\w+)\s*(.*)$/.exec(s);
  if (m) return `${carrierName(m[1])} ${({ api: 'API', data_feed: 'data feed', report_upload: 'report', webhook: 'webhook', document: 'document', portal: 'portal' })[m[2]] || m[2]}`.trim();
  return s === 'crm' ? 'CRM' : s;
};
function md(text) {
  const lines = esc(text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').split('\n');
  let out = '', inList = false;
  for (const l of lines) {
    if (/^\s*[-•]\s+/.test(l)) { if (!inList) { out += '<ul>'; inList = true; } out += `<li>${l.replace(/^\s*[-•]\s+/, '')}</li>`; continue; }
    if (inList) { out += '</ul>'; inList = false; }
    out += l.trim() ? `<p>${l}</p>` : '';
  }
  return out + (inList ? '</ul>' : '');
}
function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.style.display = 'none'; }, ms);
}

async function api(method, path, body, { raw, headers = {}, background } = {}) {
  const h = { 'X-Requested-With': 'agency-csr', ...headers };
  if (background) h['X-Background-Poll'] = '1';
  if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
  const r = await fetch('/api' + path, { method, headers: h, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && !path.startsWith('/auth/')) { state.me = null; renderLogin(data.sessionExpired ? 'Your session expired. Please sign in again.' : ''); throw new Error('Signed out'); }
  if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`), { status: r.status, data });
  return data;
}
const can = (perm) => state.me?.access?.permissions?.includes(perm);

// ------------------------------------------------------------------ status badges (color always paired with icon + label)
const STATUS_STYLE = {
  LEAD: ['muted', '○'], APP_STARTED: ['muted', '◔'], APP_SUBMITTED: ['info', '➜'], PENDING_UW: ['info', '◷'],
  REQUIREMENTS_NEEDED: ['warn', '!'], APPROVED: ['good', '✓'], ISSUED: ['info', '▣'], ISSUED_NOT_PAID: ['serious', '$'],
  PAID_IN_FORCE: ['good', '✔'], DECLINED: ['crit', '✕'], WITHDRAWN: ['muted', '↩'], CANCELED: ['crit', '⊘'], NOT_TAKEN: ['muted', '↩'], UNMAPPED: ['serious', '?'],
};
function statusFromLabel(label) {
  const L = state.me?.statusLabels || {};
  const base = String(label).replace(/\s*\(.*\)$/, '');
  return Object.keys(L).find((k) => L[k] === label || L[k] === base) || null;
}
function badge(std, label) {
  if (!std && label) std = statusFromLabel(label);
  const [tone, icon] = STATUS_STYLE[std] || ['muted', '•'];
  return `<span class="badge b-${tone}"><span aria-hidden="true">${icon}</span>${esc(label || state.me?.statusLabels?.[std] || std || 'Unknown')}</span>`;
}
const PAY_STYLE = { current: ['good', '✓'], first_received: ['info', '✓'], grace_period: ['warn', '!'], past_due: ['serious', '!'], first_not_received: ['serious', '$'], lapsed: ['crit', '⊘'], unknown: ['muted', '?'] };
const payBadge = (key, label) => (key === 'not_applicable' || !key ? '' : `<span class="badge b-${(PAY_STYLE[key] || ['muted'])[0]}" title="Payment status"><span aria-hidden="true">${(PAY_STYLE[key] || ['', '•'])[1]}</span>${esc(label)}</span>`);
const kindBadge = (k) => ({ conflict: '<span class="badge b-crit">✕ Conflict</span>', crm_behind: '<span class="badge b-warn">◷ CRM behind</span>', crm_missing: '<span class="badge b-info">＋ Missing in CRM</span>' }[k] || `<span class="badge b-muted">${esc(k)}</span>`);

// ------------------------------------------------------------------ tooltip for charts
const tip = $('#tip');
document.addEventListener('mousemove', (e) => {
  const t = e.target.closest('[data-tip]');
  if (!t) { tip.style.display = 'none'; return; }
  tip.innerHTML = t.dataset.tip; tip.style.display = 'block';
  tip.style.left = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8) + 'px'; tip.style.top = e.clientY + 14 + 'px';
});

// ------------------------------------------------------------------ login
function renderLogin(msg = '') {
  stopPolling();
  app.innerHTML = `
  <div class="login"><form class="box" id="loginForm" autocomplete="on">
    <h1><span class="mark" aria-hidden="true">✦</span>Agency AI CSR</h1><p>Life insurance agency operations</p>
    <div id="step1">
      <label for="em">Email</label><input id="em" type="email" required autocomplete="username">
      <label for="pw">Password</label><input id="pw" type="password" required autocomplete="current-password">
    </div>
    <div id="step2" hidden>
      <div id="enroll"></div>
      <label for="code">6-digit authenticator code</label><input id="code" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code">
      <div id="demoCode"></div>
    </div>
    <button class="btn primary" type="submit" id="go">Sign in</button>
    <div class="err" id="err">${esc(msg)}</div>
    <div class="alt">Don't have an account? <button type="button" class="linkbtn" id="reqLink">Request access</button></div>
    <div class="demo-accts" id="demoAccts" hidden>
      <b>Demo accounts</b> (password <code>DemoAgency!2026</code>, sandbox data only):<br>
      ${[['owner', 'Agency Owner'], ['admin', 'Administrator'], ['laura', 'Sales Manager'], ['csr', 'CSR'], ['mike', 'Agent (Mike)'], ['sarah', 'Agent (Sarah)']]
        .map(([u, l]) => `<button type="button" data-email="${u}@demo-agency.test">${l}</button>`).join('')}
    </div>
  </form></div>`;
  fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json()).then((d) => { if (d.demoMode) $('#demoAccts').hidden = false; if (d.pendingMfa) showMfaStep(null, d.demoMode); }).catch(() => {});
  $('#reqLink').addEventListener('click', renderRequestAccess);
  $('#demoAccts').addEventListener('click', (e) => { const b = e.target.closest('[data-email]'); if (b) { $('#em').value = b.dataset.email; $('#pw').value = 'DemoAgency!2026'; } });
  let mfaStage = false;
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault(); $('#err').textContent = '';
    try {
      if (!mfaStage) {
        const r = await api('POST', '/auth/login', { email: $('#em').value, password: $('#pw').value });
        if (!r.mfaRequired) return boot();
        mfaStage = true; showMfaStep(r.mfaEnrollment, !$('#demoAccts').hidden);
      } else {
        await api('POST', '/auth/mfa', { code: $('#code').value });
        boot();
      }
    } catch (err) { $('#err').textContent = err.message; }
  });
  function showMfaStep(enrollment, demo) {
    mfaStage = true; $('#step1').hidden = true; $('#step2').hidden = false; $('#go').textContent = 'Verify';
    if (enrollment) $('#enroll').innerHTML = `<div class="alertbox info">Multi-factor authentication is required. Add this key to your authenticator app: <code>${esc(enrollment.secret)}</code></div>`;
    $('#code').focus();
    if (demo) fetch('/api/auth/demo-mfa', { credentials: 'same-origin' }).then((r) => r.json()).then((d) => {
      $('#demoCode').innerHTML = `<div class="code-hint">Demo mode: the authenticator code is <b>${esc(d.code)}</b>. Real deployments never show this.</div>`;
      $('#code').value = d.code;
    }).catch(() => {});
  }
}

// ------------------------------------------------------------------ request access & first-time password setup (signed out)
const REQ_ROLES = [['agent', 'Agent — see my own clients and cases'], ['csr', 'CSR — customer service and portal check-ins'], ['sales_manager', 'Sales manager — my team'], ['admin', 'Administrator']];
function renderRequestAccess() {
  stopPolling();
  app.innerHTML = `<div class="login"><form class="box" id="reqForm" novalidate>
    <h1><span class="mark" aria-hidden="true">✦</span>Request access</h1><p>The agency owner reviews every request. You'll get an email to set your password if it's approved.</p>
    <label for="rq_name">Full name</label><input id="rq_name" type="text" maxlength="100" autocomplete="name" required>
    <label for="rq_email">Work email</label><input id="rq_email" type="email" maxlength="254" autocomplete="email" required>
    <label for="rq_role">Access you need</label><select id="rq_role">${REQ_ROLES.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select>
    <label for="rq_msg">Anything the owner should know <span class="muted">(optional)</span></label><textarea id="rq_msg" rows="3" maxlength="1000" placeholder="e.g. your manager, start date, carriers you write"></textarea>
    <div class="small muted" style="margin-top:8px">Don't include client information, SSNs or passwords here.</div>
    <button class="btn primary" type="submit" id="rqGo">Send request</button>
    <div class="err" id="rqErr"></div>
    <div class="alt"><button type="button" class="linkbtn" id="backLogin">← Back to sign in</button></div>
  </form></div>`;
  $('#backLogin').addEventListener('click', () => renderLogin());
  $('#reqForm').addEventListener('submit', async (e) => {
    e.preventDefault(); $('#rqErr').textContent = ''; $('#rqGo').disabled = true;
    try {
      const r = await api('POST', '/auth/request-access', { name: $('#rq_name').value, email: $('#rq_email').value, role: $('#rq_role').value, message: $('#rq_msg').value });
      $('#reqForm').innerHTML = `<h1><span class="mark" aria-hidden="true">✦</span>Request sent</h1><div class="ok">✓ ${esc(r.message)}</div><div class="alt"><button type="button" class="linkbtn" id="backLogin2">← Back to sign in</button></div>`;
      $('#backLogin2').addEventListener('click', () => renderLogin());
    } catch (err) { $('#rqErr').textContent = err.message; $('#rqGo').disabled = false; }
  });
}
async function renderSetup(token) {
  stopPolling();
  app.innerHTML = `<div class="login"><form class="box" id="setupForm" novalidate><h1><span class="mark" aria-hidden="true">✦</span>Set your password</h1><div id="setupBody"><p>Checking your link…</p></div></form></div>`;
  let info;
  try { info = await api('GET', '/auth/setup?token=' + encodeURIComponent(token)); }
  catch (err) { $('#setupBody').innerHTML = `<div class="err">${esc(err.message)}</div><div class="alt"><a href="/">Go to sign in</a></div>`; return; }
  $('#setupBody').innerHTML = `<p>Welcome, ${esc(info.name)}. Your access: <b>${esc(info.role)}</b>.</p>
    <label for="su_email">Email</label><input id="su_email" type="email" value="${esc(info.email)}" readonly autocomplete="username">
    <label for="su_pw">New password</label><input id="su_pw" type="password" autocomplete="new-password" required>
    <label for="su_pw2">Repeat password</label><input id="su_pw2" type="password" autocomplete="new-password" required>
    <div class="small muted" style="margin-top:6px">At least 12 characters. Next you'll sign in and set up an authenticator app.</div>
    <button class="btn primary" type="submit" id="suGo">Save password</button><div class="err" id="suErr"></div>`;
  $('#setupForm').addEventListener('submit', async (e) => {
    e.preventDefault(); $('#suErr').textContent = '';
    if ($('#su_pw').value !== $('#su_pw2').value) { $('#suErr').textContent = 'The passwords do not match.'; return; }
    $('#suGo').disabled = true;
    try {
      await api('POST', '/auth/setup', { token, password: $('#su_pw').value });
      history.replaceState(null, '', location.pathname); // drop the one-time token from the address bar
      renderLogin('Password saved. Sign in to finish setting up two-step sign-in.');
      $('#em').value = info.email;
    } catch (err) { $('#suErr').textContent = err.message; $('#suGo').disabled = false; }
  });
}

// ------------------------------------------------------------------ shell
const NAV = [
  ['dashboard', '▦', 'Dashboard'], ['assistant', '✦', 'AI Assistant'], ['policies', '☰', 'Policies & Apps'],
  ['attention', '⚑', 'Needs Attention'], ['checkins', '✎', 'Portal Check-ins', 'carrier.enter'], ['emails', '✉', 'Carrier Emails', 'carrier.enter'], ['reports', '⇪', 'Carrier Reports', 'carrier.enter'], ['discrepancies', '⇄', 'CRM vs Carrier'], ['notifications', '🔔', 'Notifications'],
];
function shell(active, title, sub = '', right = '') {
  const m = state.me;
  const adminLinks = [];
  if (can('policies.read')) adminLinks.push(['integrations', '⛓', 'Integrations']);
  if (can('users.manage') || can('audit.read') || can('settings.manage')) adminLinks.push(['admin', '⚙', 'Administration']);
  const link = ([k, i, l]) => `<a href="#/${k}" class="${active === k ? 'on' : ''}"><span class="ico" aria-hidden="true">${i}</span>${l}${k === 'notifications' && m.unread ? `<span class="count">${m.unread}</span>` : ''}${k === 'emails' && m.emailsToReview ? `<span class="count req" title="Carrier emails to review">${m.emailsToReview}</span>` : ''}${k === 'admin' && m.pendingAccessRequests ? `<span class="count req" title="Access requests waiting">${m.pendingAccessRequests}</span>` : ''}</a>`;
  app.innerHTML = `
  <div class="shell">
    <aside class="side">
      <div class="brand"><span class="mark" aria-hidden="true">✦</span>Agency AI CSR<small>Life insurance operations</small></div>
      <nav class="nav">${NAV.filter((n) => !n[3] || can(n[3])).map(link).join('')}<div class="sect">System</div>${adminLinks.map(link).join('')}</nav>
      <div class="me"><b>${esc(m.user.name)}</b>${esc(m.access.roleLabel)} · ${esc(m.access.scope === 'agency' ? 'all agents' : m.access.scope === 'team' ? 'team' : 'own book')}
        <br><button id="logout">Sign out</button></div>
    </aside>
    <main class="main">
      ${m.demoMode ? `<div class="demo-banner">Sandbox mode — fictional clients and agents, and a stand-in for PolicyTek. Carrier names are real; every case, status and reason is made up. No real client data.</div>` : ''}
      <div class="topbar"><div><h1>${esc(title)}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}</div><div class="right">${right}</div></div>
      <div class="page" id="page"><div class="empty">Loading…</div></div>
    </main>
  </div>`;
  $('#logout').addEventListener('click', async () => { await api('POST', '/auth/logout', {}).catch(() => {}); state.me = null; state.conv = { id: null, messages: [] }; renderLogin(); });
  return $('#page');
}

// ------------------------------------------------------------------ tables
function table(columns, rows, { onRow, empty = 'No records.', max } = {}) {
  if (!rows.length) return `<div class="empty">${esc(empty)}</div>`;
  const shown = max ? rows.slice(0, max) : rows;
  return `<div class="tbl-wrap"><table class="t"><thead><tr>${columns.map((c) => `<th class="${c.num ? 'num' : ''}">${esc(c.label)}</th>`).join('')}</tr></thead><tbody>
  ${shown.map((r, i) => `<tr class="${onRow ? 'click' : ''}" data-row="${i}" ${onRow && r.id ? `data-href="${esc(onRow(r))}"` : ''}>${columns.map((c) => `<td class="${c.num ? 'num' : ''} ${c.cls || ''}">${cell(c, r)}</td>`).join('')}</tr>`).join('')}
  </tbody></table></div>${max && rows.length > max ? `<div class="tbl-foot">Showing ${max} of ${rows.length}</div>` : ''}`;
}
function cell(c, r) {
  const v = r[c.key];
  if (c.render) return c.render(r);
  switch (c.fmt) {
    case 'money': return money(v);
    case 'date': return v ? `${fmtDay(v)}` : '—';
    case 'list': return Array.isArray(v) && v.length ? v.map((x) => esc(typeof x === 'string' ? x : x.description || x.label || JSON.stringify(x))).join('<br>') : '<span class="muted">None</span>';
    case 'official': return v ? `<span class="tag official">Carrier</span> ${esc(v)}` : '<span class="muted small">Carrier gave no reason</span>';
    case 'suggested': return v ? `<span class="tag suggest">Suggested</span> ${esc(v)}` : '—';
  }
  if (c.key === 'statusLabel' || c.key === 'status') return badge(r.status && STATUS_STYLE[r.status] ? r.status : null, r.statusLabel || v) + (r.paymentKey && r.paymentKey !== 'not_applicable' ? `<div class="pay-line">${payBadge(r.paymentKey, r.paymentStatus)}</div>` : '');
  if (c.key === 'kind') return kindBadge(v);
  if (c.key === 'source') return `<span class="src">${esc(v)}</span>`;
  if (typeof v === 'number') return num(v);
  return v == null || v === '' ? '<span class="muted">—</span>' : esc(v);
}
const POLICY_COLS = [
  { key: 'client', label: 'Client' }, { key: 'agent', label: 'Agent' }, { key: 'carrier', label: 'Carrier' },
  { key: 'policyNumber', label: 'Policy #', render: (r) => esc(r.policyNumber || (r.applicationNumber ? `App ${r.applicationNumber}` : '—')) },
  { key: 'statusLabel', label: 'Status · payment' }, { key: 'statusDate', label: 'Status date', fmt: 'date' },
  { key: 'outstandingIssue', label: 'Outstanding issue', cls: 'issue', render: (r) => (r.outstandingIssue ? esc(r.outstandingIssue) : '<span class="muted">—</span>') + (r.openDiscrepancies ? ` <span class="badge b-warn" title="CRM and carrier disagree">⇄ ${r.openDiscrepancies}</span>` : '') + (r.needsReview ? ' <span class="badge b-serious">? Review</span>' : '') },
  { key: 'nextAction', label: 'Recommended next action', cls: 'next' },
  { key: 'source', label: 'Source · as of', render: (r) => `<span class="src">${esc(r.source || srcLabel(r.statusSource))}${r.lastCarrierUpdate || r.statusDate ? ' · ' + fmtDay(r.lastCarrierUpdate || r.statusDate) : ''}</span>` },
];
function wireRows(root) {
  root.addEventListener('click', (e) => {
    if (e.target.closest('a,button,input,select,textarea')) return;
    const tr = e.target.closest('tr[data-href]'); if (tr) location.hash = tr.dataset.href;
  });
}

// ------------------------------------------------------------------ bar charts (single series → one hue, no legend)
function bars(rows, metric, fmt = num) {
  const data = rows.filter((r) => r[metric] != null).sort((a, b) => b[metric] - a[metric]);
  if (!data.length) return '<div class="empty">No data for this period.</div>';
  const max = Math.max(...data.map((r) => r[metric]), 1);
  return `<div class="bars" role="img" aria-label="Bar chart">${data.map((r) => {
    const t = `<b>${esc(r.name)}</b><br>${esc(METRICS[metric] || metric)}: ${fmt(r[metric])}<br>Submitted ${num(r.submitted)} · Issued ${num(r.issued)} · Paid ${num(r.paid)}`;
    return `<div class="n hit" data-tip="${esc(t)}">${esc(r.name)}</div><div class="track hit" data-tip="${esc(t)}"><div class="bar" style="width:${(r[metric] / max) * 100}%"></div></div><div class="val">${fmt(r[metric])}</div>`;
  }).join('')}</div>`;
}
const METRICS = { issued_premium: 'Issued annual premium', submitted: 'Applications submitted', issued: 'Policies issued', paid: 'Paid / in force', pending_now: 'Pending now', commissions: 'Commissions' };

// ------------------------------------------------------------------ dashboard
const dash = { range: 'this_month', from: '', to: '', agentId: '', carrierId: '', metric: 'issued_premium', view: { agent: 'chart', carrier: 'chart' } };
async function renderDashboard() {
  const page = shell('dashboard', state.me.access.scope === 'own' ? 'My dashboard' : state.me.access.scope === 'team' ? 'Team dashboard' : 'Agency dashboard', state.me.access.scope === 'own' ? 'Your own book of business, from the CRM and carrier data' : 'Everything going on in the agency, from the CRM and carrier data', `<a class="btn primary" href="#/assistant">✦ Ask the assistant</a>`);
  const qs = new URLSearchParams({ range: dash.range, ...(dash.range === 'custom' ? { from: dash.from, to: dash.to } : {}), ...(dash.agentId ? { agentId: dash.agentId } : {}), ...(dash.carrierId ? { carrierId: dash.carrierId } : {}) });
  let d, probs;
  try { [d, probs] = await Promise.all([api('GET', '/dashboard?' + qs), api('GET', '/problems?kind=all' + (dash.agentId ? '&agentId=' + dash.agentId : ''))]); }
  catch (e) { page.innerHTML = `<div class="alertbox crit">${esc(e.message)}</div>`; return; }
  const o = d.overview, R = o.range;
  const periodQ = (extra) => `#/policies?${new URLSearchParams({ range: dash.range, ...(dash.range === 'custom' ? { from: dash.from, to: dash.to } : {}), ...(dash.agentId ? { agentId: dash.agentId } : {}), ...(dash.carrierId ? { carrierId: dash.carrierId } : {}), ...extra })}`;
  const nowQ = (extra) => `#/policies?${new URLSearchParams({ ...(dash.agentId ? { agentId: dash.agentId } : {}), ...(dash.carrierId ? { carrierId: dash.carrierId } : {}), ...extra })}`;
  const tile = (label, value, sub, href, alert) => `<a class="kpi ${alert ? 'alert' : ''}" href="${href}"><div class="l">${label}</div><div class="v">${value}</div><div class="s">${sub || '&nbsp;'}</div></a>`;
  const T = o.thresholds;
  page.innerHTML = `
    <div class="filters" id="dashFilters">
      <label>Period <select id="fRange">${[['today', 'Today'], ['this_week', 'This week'], ['this_month', 'This month'], ['last_month', 'Last month'], ['custom', 'Custom range']].map(([v, l]) => `<option value="${v}" ${dash.range === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <span id="customDates" ${dash.range === 'custom' ? '' : 'hidden'}><input type="date" id="fFrom" value="${esc(dash.from)}"> – <input type="date" id="fTo" value="${esc(dash.to)}"> <button class="btn sm" id="applyDates">Apply</button></span>
      ${d.agents.length > 1 ? `<label>Agent <select id="fAgent"><option value="">All agents</option>${d.agents.map((a) => `<option value="${a.id}" ${dash.agentId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>` : ''}
      <label>Carrier <select id="fCarrier"><option value="">All carriers</option>${d.carriers.map((c) => `<option value="${c.id}" ${dash.carrierId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      <span class="muted small">${esc(R.label)}: ${esc(R.from)} → ${esc(R.to)}</span>
    </div>
    ${o.portalCheckDueNow && can('carrier.enter') ? `<div class="due-banner"><span class="n">${num(o.portalCheckDueNow)}</span><div><b>open case${o.portalCheckDueNow === 1 ? '' : 's'} due for a carrier portal check</b><br><span class="small">Not checked in the carrier's agent portal for ${T.portalCheckDays}+ days. Carrier status here is only as fresh as the last check-in.</span></div>${can('carrier.enter') ? '<a class="btn primary" href="#/checkins">Start check-ins</a>' : '<a class="btn" href="#/policies?portalDue=1">See cases</a>'}</div>` : ''}
    <div class="kpi-group">${esc(R.label)}</div>
    <div class="kpis k6">
      ${tile('Applications submitted', num(o.submitted), 'by submission date', periodQ({ dateField: 'submitted' }))}
      ${tile('Policies issued', num(o.issued), `${money(o.issuedPremium)} annual premium`, periodQ({ dateField: 'issued' }))}
      ${tile('Became paid / in force', num(o.paid), 'carrier-confirmed', periodQ({ status: 'PAID_IN_FORCE' }))}
      ${tile('Declined', num(o.declined), 'incl. postponed', periodQ({ status: 'DECLINED' }))}
      ${tile('Canceled', num(o.canceled), '', periodQ({ status: 'CANCELED' }))}
      ${tile('Withdrawn / not taken', num(o.withdrawn), '', periodQ({ status: 'WITHDRAWN,NOT_TAKEN' }))}
    </div>
    <div class="kpi-group">Right now</div>
    <div class="kpis k5">
      ${tile('Pending applications', num(o.pendingNow), 'submitted, not yet decided', nowQ({ group: 'pending' }))}
      ${tile('Outstanding requirements', num(o.outstandingRequirementsNow), 'carrier-listed, still open', nowQ({ hasReq: '1' }), o.outstandingRequirementsNow)}
      ${tile(`Pending > ${T.pendingDays} days`, num(o.pendingOverThresholdNow), 'since submission', nowQ({ pendingMoreThanDays: T.pendingDays }), o.pendingOverThresholdNow)}
      ${tile('Issued, not paid', num(o.issuedUnpaidNow), 'carrier says premium not received', nowQ({ status: 'ISSUED_NOT_PAID' }), o.issuedUnpaidNow)}
      ${tile('Issued, payment unknown', num(o.issuedPaymentUnknownNow), 'carrier does not report payment', nowQ({ status: 'ISSUED' }))}
      ${tile(`No update in ${T.staleDays}+ days`, num(o.awaitingFollowUpNow), 'open records to follow up', nowQ({ notUpdated: T.staleDays }))}
      ${tile('CRM ↔ carrier differences', num(o.discrepanciesNow), 'open discrepancies', '#/discrepancies', o.discrepanciesNow)}
      ${tile('Needs human review', num(o.needsReviewNow), 'unmapped carrier status', nowQ({ needsReview: '1' }), o.needsReviewNow)}
      ${tile('Premium behind', num(o.premiumBehindNow), 'in force, grace period or past due', nowQ({ payment: 'behind' }), o.premiumBehindNow)}
      ${tile('Due for portal check', num(o.portalCheckDueNow), `not checked in ${T.portalCheckDays}+ days`, can('carrier.enter') ? '#/checkins' : nowQ({ portalDue: '1' }), o.portalCheckDueNow)}
    </div>
    <div class="grid2">
      ${prodCard('agent', 'Production by agent', d.byAgent)}
      ${prodCard('carrier', 'Production by carrier', d.byCarrier)}
    </div>
    <div class="card"><h2>Needs attention <span class="hint">declines, postponements, requirements, stalled and unpaid — with the carrier's own reasons</span><span class="right"><a class="btn sm" href="#/attention">View all ${probs.length}</a></span></h2>
      <div id="probTbl">${problemsTable(probs, 8)}</div></div>`;
  wireRows(page);
  const reload = () => renderDashboard();
  $('#fRange').addEventListener('change', (e) => { dash.range = e.target.value; if (dash.range === 'custom') { $('#customDates').hidden = false; return; } reload(); });
  $('#applyDates')?.addEventListener('click', () => { dash.from = $('#fFrom').value; dash.to = $('#fTo').value; if (!dash.from || !dash.to) return toast('Choose both dates'); reload(); });
  $('#fAgent')?.addEventListener('change', (e) => { dash.agentId = e.target.value; reload(); });
  $('#fCarrier').addEventListener('change', (e) => { dash.carrierId = e.target.value; reload(); });
  page.addEventListener('click', (e) => {
    const b = e.target.closest('[data-view]'); if (b) { dash.view[b.dataset.dim] = b.dataset.view; reload(); }
  });
  page.addEventListener('change', (e) => { if (e.target.matches('.metricSel')) { dash.metric = e.target.value; reload(); } });
}
function prodCard(dim, title, data) {
  const metrics = ['issued_premium', 'submitted', 'issued', 'paid', 'pending_now', ...(data.commissionsAvailable ? ['commissions'] : [])];
  const fmt = dash.metric === 'issued_premium' || dash.metric === 'commissions' ? money : num;
  const metric = metrics.includes(dash.metric) ? dash.metric : 'issued_premium';
  const view = dash.view[dim];
  const cols = [{ key: 'name', label: dim === 'agent' ? 'Agent' : 'Carrier' }, { key: 'submitted', label: 'Submitted', num: 1 }, { key: 'issued', label: 'Issued', num: 1 },
    { key: 'issued_premium', label: 'Issued premium', fmt: 'money', num: 1 }, { key: 'paid', label: 'Paid', num: 1 }, { key: 'pending_now', label: 'Pending now', num: 1 },
    { key: 'unpaid_now', label: 'Unpaid now', num: 1 }, { key: 'declined', label: 'Declined', num: 1 }, { key: 'canceled', label: 'Canceled', num: 1 },
    ...(data.commissionsAvailable ? [{ key: 'commissions', label: 'Commissions', fmt: 'money', num: 1 }] : [])];
  return `<div class="card"><h2>${title}<span class="right">
      <select class="metricSel" aria-label="Metric">${metrics.map((m) => `<option value="${m}" ${m === metric ? 'selected' : ''}>${METRICS[m]}</option>`).join('')}</select>
      <button class="btn sm ${view === 'chart' ? 'primary' : ''}" data-dim="${dim}" data-view="chart">Chart</button><button class="btn sm ${view === 'table' ? 'primary' : ''}" data-dim="${dim}" data-view="table">Table</button></span></h2>
    ${view === 'chart' ? bars(data.rows, metric, fmt) : table(cols, data.rows)}
    ${dim === 'carrier' ? '<div class="muted small" style="margin-top:8px">Commissions by carrier appear only where the carrier provides commission statements.</div>' : ''}</div>`;
}
function problemsTable(rows, max) {
  const cols = [
    { key: 'client', label: 'Client', render: (r) => `<b>${esc(r.client)}</b><div class="small muted">${esc(r.policyNumber || '')}</div>` },
    { key: 'carrier', label: 'Carrier · Agent', render: (r) => `${esc(r.carrier)}<div class="small muted">${esc(r.agent)}</div>` },
    { key: 'status', label: 'Status', render: (r) => `${badge(null, r.status)}${r.problem.includes('premium_behind') ? `<div class="pay-line"><span class="badge b-warn">! ${esc(r.paymentStatus)}</span></div>` : ''}<div style="margin-top:4px">${r.problem.filter((p) => !['declined', 'postponed'].includes(p)).map((p) => `<span class="badge b-muted">${esc(PROBLEM_LABEL[p] || p)}</span>`).join(' ')}</div><div class="small muted">applied ${fmtDay(r.applicationDate)}</div>` },
    { key: 'officialCarrierReason', label: 'Carrier’s reason (official)', fmt: 'official', cls: 'wide' },
    { key: 'outstandingRequirements', label: 'Outstanding requirements', fmt: 'list', cls: 'mid' },
    { key: 'suggestedNextStep', label: 'Suggested next step', fmt: 'suggested', cls: 'next wide' },
    { key: 'latestCarrierUpdate', label: 'Latest carrier update', render: (r) => `<span class="src">${fmtDay(r.latestCarrierUpdate)}<br>${esc(srcLabel(r.source))}</span>` },
  ];
  return table(cols, rows, { onRow: (r) => `#/policy/${r.id}`, max, empty: 'Nothing needs attention.' });
}
const PROBLEM_LABEL = { declined: 'Declined', postponed: 'Postponed', withdrawn: 'Withdrawn / not taken', requirements: 'Requirements', unpaid: 'Issued unpaid', premium_behind: 'Premium behind', stalled: 'Pending too long', rated: 'Approved with rating', aps: 'APS', medical_records: 'Medical records', financial: 'Financial', signature: 'Signature', initial_premium: 'Initial premium' };

// ------------------------------------------------------------------ policies list
async function renderPolicies(params) {
  const page = shell('policies', 'Policies & applications', 'Search by client name, phone, email, policy or application number');
  const p = new URLSearchParams(params);
  const meta = await api('GET', '/dashboard?range=this_month').catch(() => ({ agents: [], carriers: [] }));
  const L = state.me.statusLabels;
  const set = (k, v) => { if (v) p.set(k, v); else p.delete(k); location.hash = '#/policies?' + p; };
  const filterChips = [];
  if (p.get('range')) filterChips.push(`${p.get('dateField') || 'status'} date: ${p.get('range').replace(/_/g, ' ')}${p.get('from') ? ` ${p.get('from')}–${p.get('to')}` : ''}`);
  if (p.get('portalDue')) filterChips.push(`due for portal check (${state.me.portalCheckDays}+ days)`);
  page.innerHTML = `
    <div class="filters">
      <input type="text" id="q" placeholder="Name, phone, email, policy #" value="${esc(p.get('q') || '')}" style="width:260px">
      <select id="grp"><option value="">All statuses</option>${[['pending', 'Pending (all)'], ['issued', 'Issued (all)'], ['unpaid', 'Issued not paid'], ['paid', 'Paid / in force'], ['closed_unsuccessful', 'Declined / withdrawn / canceled'], ['pre_submission', 'Not yet submitted']].map(([v, l]) => `<option value="${v}" ${p.get('group') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select id="pay"><option value="">Any payment status</option>${[['behind', 'Behind (grace or past due)'], ['current', 'Premium current'], ['grace_period', 'In grace period'], ['past_due', 'Past due'], ['lapsed', 'Lapsed'], ['first_not_received', 'First premium not received'], ['first_received', 'First premium received'], ['unknown', 'Not reported']].map(([v, l]) => `<option value="${v}" ${p.get('payment') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select id="st"><option value="">Any exact status</option>${Object.entries(L).map(([k, l]) => `<option value="${k}" ${p.get('status') === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      ${meta.agents.length > 1 ? `<select id="ag"><option value="">All agents</option>${meta.agents.map((a) => `<option value="${a.id}" ${p.get('agentId') === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>` : ''}
      <select id="ca"><option value="">All carriers</option>${meta.carriers.map((c) => `<option value="${c.id}" ${p.get('carrierId') === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      <label class="chk"><input type="checkbox" data-flag="hasReq" ${p.get('hasReq') ? 'checked' : ''}>Outstanding requirements</label>
      <label class="chk"><input type="checkbox" data-flag="notUpdated" data-val="7" ${p.get('notUpdated') ? 'checked' : ''}>Not updated 7+ days</label>
      <label class="chk"><input type="checkbox" data-flag="hasDiscrepancy" ${p.get('hasDiscrepancy') ? 'checked' : ''}>CRM mismatch</label>
      <label class="chk"><input type="checkbox" data-flag="needsReview" ${p.get('needsReview') ? 'checked' : ''}>Needs review</label>
      ${filterChips.map((c) => `<span class="badge b-info">${esc(c)} <a href="#" id="clrRange" aria-label="Clear">✕</a></span>`).join('')}
      ${p.get('pendingMoreThanDays') ? `<span class="badge b-info">Pending > ${esc(p.get('pendingMoreThanDays'))} days <a href="#" id="clrPend">✕</a></span>` : ''}
    </div>
    <div id="res"><div class="empty">Loading…</div></div>`;
  $('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') set('q', e.target.value.trim()); });
  $('#grp').addEventListener('change', (e) => { p.delete('status'); set('group', e.target.value); });
  $('#st').addEventListener('change', (e) => { p.delete('group'); set('status', e.target.value); });
  $('#pay').addEventListener('change', (e) => set('payment', e.target.value));
  $('#ag')?.addEventListener('change', (e) => set('agentId', e.target.value));
  $('#ca').addEventListener('change', (e) => set('carrierId', e.target.value));
  page.querySelectorAll('[data-flag]').forEach((c) => c.addEventListener('change', () => set(c.dataset.flag, c.checked ? c.dataset.val || '1' : '')));
  $('#clrRange')?.addEventListener('click', (e) => { e.preventDefault(); ['range', 'from', 'to', 'dateField', 'portalDue'].forEach((k) => p.delete(k)); location.hash = '#/policies?' + p; });
  $('#clrPend')?.addEventListener('click', (e) => { e.preventDefault(); set('pendingMoreThanDays', ''); });
  try {
    const r = await api('GET', '/policies?' + p);
    $('#res').innerHTML = `<div class="muted small" style="margin-bottom:8px">${num(r.total)} record${r.total === 1 ? '' : 's'}${r.truncated ? ` — showing first ${r.rows.length}` : ''}. Click a row to open the full record.</div>` + table(POLICY_COLS, r.rows, { onRow: (x) => `#/policy/${x.id}`, empty: 'No records match these filters.' });
    wireRows($('#res'));
  } catch (e) { $('#res').innerHTML = `<div class="alertbox crit">${esc(e.message)}</div>`; }
}

// ------------------------------------------------------------------ policy detail
function fieldVal(f) {
  if (f.state === 'not_provided') return `<span class="unavail">Not available from this carrier</span>`;
  if (f.state === 'reported_empty') return `<span class="unavail">None reported by carrier</span>`;
  if (f.state === 'empty_in_crm' || f.state === 'unknown' || f.value == null || f.value === '') return `<span class="unavail">Unavailable${f.state === 'empty_in_crm' ? ' (blank in CRM)' : ''}</span>`;
  if (/premium|amount|face/i.test(f.key) && typeof f.value === 'number') return money(f.value);
  if (typeof f.value === 'string' && /^[a-z]+(_[a-z]+)+$/.test(f.value)) return esc(f.value.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));
  return esc(f.value);
}
function stmtPanels(d, { compact } = {}) {
  let h = '';
  for (const o of d.officialCarrierDecision || []) h += `<div class="stmt official"><div class="hd"><span class="tag official">Official carrier decision</span><span class="meta">${esc(srcLabel(o.source))} · as of ${fmtDate(o.asOf)}</span></div><blockquote>“${esc(o.text)}”</blockquote></div>`;
  if (d.status?.std === 'DECLINED' && !(d.officialCarrierDecision || []).length) h += `<div class="stmt official"><div class="hd"><span class="tag official">Official carrier decision</span></div><div class="unavail">The carrier marked this ${esc(d.status.label.toLowerCase())} but did not provide a reason through this integration. Contact the carrier's underwriting department for the official reason.</div></div>`;
  const reqs = (d.carrierRequirements || []).filter((r) => !compact || r.status === 'outstanding' || r.status === 'in_review');
  if (reqs.length) h += `<div class="stmt req"><div class="hd"><span class="tag req">Carrier-provided requirements</span><span class="meta">${esc(srcLabel(reqs[0].source))} · as of ${fmtDate(reqs[0].asOf)}</span></div><ul>${reqs.map((r) =>
    `<li><b>${esc(r.description)}</b> <span class="muted small">(${esc(r.categoryLabel)}${r.code ? ', code ' + esc(r.code) : ''})</span> — ${reqStatus(r)}${r.responsible ? ` · responsible: ${esc(r.responsible)}` : ''}${r.daysOutstanding != null ? ` · ${r.daysOutstanding} days outstanding` : ''}</li>`).join('')}</ul></div>`;
  for (const n of d.carrierActionNotes || []) h += `<div class="stmt req"><div class="hd"><span class="tag req">Carrier note</span><span class="meta">${esc(srcLabel(n.source))} · ${fmtDate(n.asOf)}</span></div><blockquote>“${esc(n.text)}”</blockquote></div>`;
  for (const i of d.aiInterpretation || []) h += `<div class="stmt interp"><div class="hd"><span class="tag interp">AI interpretation — not a carrier statement</span></div>${esc(i.text || i)}</div>`;
  if ((d.suggestedNextActions || []).length) h += `<div class="stmt suggest"><div class="hd"><span class="tag suggest">Suggested next action</span><span class="meta">system suggestion — agent/CSR decides</span></div><ul>${d.suggestedNextActions.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>`;
  return h || '<div class="muted">No carrier decision, requirements or notes reported.</div>';
}
const reqStatus = (r) => ({ outstanding: '<span class="badge b-warn">! Outstanding</span>', in_review: '<span class="badge b-info">◷ In review at carrier</span>', received: '<span class="badge b-good">✓ Received</span>', waived: '<span class="badge b-muted">Waived</span>', no_longer_listed: '<span class="badge b-muted">No longer listed by carrier</span>' }[r.status] || esc(r.status));

async function renderPolicy(id, { contact, enter } = {}) {
  const page = shell('policies', 'Policy record', '<a href="#/policies">← All policies</a>');
  let d;
  try { d = await api('GET', `/policies/${encodeURIComponent(id)}${contact ? '?contact=1' : ''}`); }
  catch (e) { page.innerHTML = `<div class="alertbox crit">${esc(e.status === 404 ? 'Record not found, or you do not have access to it.' : e.message)}</div>`; return; }
  const F = Object.fromEntries(d.fields.map((f) => [f.key, f]));
  const pn = F.policy_number?.value || (F.application_number?.value ? 'App ' + F.application_number.value : '—');
  const openDisc = d.discrepancies.filter((x) => x.status === 'open');
  const crmName = state.me.crmName;
  page.innerHTML = `
  <div class="card">
    <div class="dhead">
      <div><div class="title">${esc(d.client)}</div>
        <div class="facts">${esc(d.carrier)} · ${esc(pn)} · ${esc(F.product_name?.value || 'Product unavailable')} · Agent ${esc(d.agent)}</div></div>
      <div class="actions">
        ${d.crmUrl ? `<a class="btn" href="${esc(d.crmUrl)}" target="_blank" rel="noopener">Open in ${esc(crmName)} ↗</a>` : ''}
        ${d.permissions.portalEntry ? `<button class="btn primary" id="enterBtn">✎ Update from carrier portal</button>` : d.permissions.sync && d.integrationType !== 'manual_entry' ? `<button class="btn" id="refresh">↻ Refresh from carrier</button>` : ''}
        <a class="btn" href="#/assistant?ask=${encodeURIComponent(`Why didn't ${d.client}'s ${d.carrier} application go through? Policy ${F.policy_number?.value || F.application_number?.value || ''}`)}">✦ Ask assistant</a>
      </div>
    </div>
    <div class="statusline">
      <div><div class="lbl">Standardized status</div>${badge(d.status.std, d.status.label)}${d.decision ? ` <span class="badge b-muted">${esc(d.decision.label)}</span>` : ''}</div>
      <div><div class="lbl">Carrier's original status</div>${d.status.carrierRaw ? `“${esc(d.status.carrierRaw)}”` : '<span class="unavail">Not reported</span>'}</div>
      <div><div class="lbl">${esc(crmName)} stage</div>“${esc(d.status.crmRaw || '—')}”</div>
      <div><div class="lbl">Payment status</div>${payBadge(d.payment.key, d.payment.label) || '<span class="muted">Not issued yet</span>'}</div>
      <div><div class="lbl">Status date</div>${fmtDay(d.status.date)}</div>
      <div><div class="lbl">Source · last updated</div>${esc(srcLabel(d.status.source))} · ${fmtDate(d.status.asOf)}</div>
      <div><div class="lbl">${d.integrationType === 'manual_entry' ? 'Last portal check' : 'Last carrier sync'}</div>${d.lastCarrierSync ? `${fmtDate(d.lastCarrierSync)} (${ago(d.lastCarrierSync)})` : '<span class="unavail">Never checked</span>'}</div>
    </div>
    ${d.status.note ? `<div class="alertbox info">${esc(d.status.note)}</div>` : ''}
    ${d.needsReview ? `<div class="alertbox warn">⚠ Needs human review: ${esc(d.reviewReason || 'carrier status could not be mapped')}. The system will not assume a status.</div>` : ''}
    ${d.integrationType === 'manual_entry' && (!d.lastCarrierSync || (Date.now() - new Date(d.lastCarrierSync)) / 864e5 > state.me.portalCheckDays) && !['PAID_IN_FORCE', 'DECLINED', 'WITHDRAWN', 'NOT_TAKEN', 'CANCELED', 'LEAD', 'APP_STARTED'].includes(d.status.std) ? `<div class="alertbox warn">✎ Due for a portal check: ${d.lastCarrierSync ? `last checked ${ago(d.lastCarrierSync)}` : 'never checked'} in the ${esc(d.carrier)} agent portal.</div>` : ''}
    ${openDisc.length ? `<div class="alertbox warn">⇄ ${openDisc.length} difference${openDisc.length > 1 ? 's' : ''} between ${esc(crmName)} and the carrier — see “CRM vs carrier” below.</div>` : ''}
  </div>
  <div id="entrySlot"></div>
  <div class="grid2">
    <div class="card"><h2>Underwriting & decision <span class="hint">carrier statements are kept separate from system suggestions</span></h2>${stmtPanels(d)}</div>
    <div class="card"><h2>CRM vs carrier ${openDisc.length ? `<span class="badge b-warn">${openDisc.length} open</span>` : '<span class="badge b-good">✓ In agreement</span>'}
        <span class="right">${d.permissions.crmWrite && openDisc.length ? `<button class="btn sm primary" id="propose">Propose CRM update…</button>` : ''}</span></h2>
      ${d.discrepancies.length ? table([{ key: 'fieldLabel', label: 'Field' }, { key: 'kind', label: 'Type' }, { key: 'crmDisplay', label: `${crmName} says` }, { key: 'carrierDisplay', label: 'Carrier says' },
        { key: 'status', label: 'State', render: (x) => x.status === 'open' ? `<span class="badge b-warn">Open</span>${d.permissions.resolve ? ` <button class="btn sm" data-resolve="${x.id}">Resolve…</button>` : ''}` : `<span class="badge b-good">✓ ${esc(x.status.replace(/_/g, ' '))}</span><div class="small muted">${esc(x.resolution_note || '')}</div>` }], d.discrepancies)
        : `<div class="muted">The ${esc(crmName)} record matches the latest carrier data for status, policy number and dates.</div>`}
      <div id="actionSlot"></div>
      <h2 style="margin-top:16px">${esc(crmName)} change history <span class="hint">old value kept for every update</span></h2>
      ${table([{ key: 'created_at', label: 'When', render: (x) => fmtDate(x.created_at) }, { key: 'field', label: 'Field' }, { key: 'old_value', label: 'Old value' }, { key: 'new_value', label: 'New value' },
        { key: 'actor', label: 'By', render: (x) => esc(x.actor_name || 'Automated carrier sync') + `<div class="src">${esc(x.source)}</div>` }, { key: 'confirmed', label: 'Verified', render: (x) => x.confirmed ? '<span class="badge b-good">✓ Read-back confirmed</span>' : '<span class="badge b-crit">✕ Not confirmed</span>' }], d.crmChanges, { empty: 'No updates have been written to the CRM for this record.' })}
    </div>
  </div>
  <div class="card"><h2>Policy information <span class="hint">every field shows its source and when it was last updated</span></h2>
    <div class="fields">${d.fields.map((f) => `<div class="field"><div class="k">${esc(f.label)}</div><div class="val">${fieldVal(f)}</div><div class="prov">${f.source ? `${esc(srcLabel(f.source))}${f.asOf ? ' · ' + fmtDate(f.asOf) : ''}` : 'no source'}${f.carrierNotProvided ? ` · ${esc(f.carrierNotProvided)}` : ''}</div></div>`).join('')}</div>
  </div>
  <div class="grid2">
    <div class="card"><h2>Client contact <span class="hint">viewing is logged</span></h2>
      ${d.contact ? `<div class="kv"><div>Email</div><div>${esc(d.contact.email || '—')}</div><div>Phone</div><div>${esc(d.contact.phone || '—')}</div><div>Date of birth</div><div>${esc(d.contact.dob || '—')}</div><div>State</div><div>${esc(d.contact.state || '—')}</div></div>`
        : can('clients.contact.read') ? `<button class="btn" id="reveal">Show contact details</button>` : '<div class="muted">Your role does not include client contact details.</div>'}
    </div>
    <div class="card"><h2>Documents <span class="hint">encrypted at rest; automated extraction always needs human review</span></h2>
      ${table([{ key: 'filename', label: 'File' }, { key: 'mime', label: 'Type' }, { key: 'created_at', label: 'Uploaded', render: (x) => fmtDate(x.created_at) + (x.extraction?.needsHumanReview ? ' <span class="badge b-warn">! Review extraction</span>' : '') },
        { key: 'id', label: '', render: (x) => `<a class="btn sm" href="/api/documents/${esc(x.id)}">Download</a>` }], d.documents, { empty: 'No documents attached.' })}
      ${d.permissions.upload ? `<div style="margin-top:10px"><input type="file" id="docFile" accept=".pdf,.png,.jpg,.jpeg,.txt,.csv"> <button class="btn sm" id="docUp">Upload</button></div>` : ''}
    </div>
  </div>
  <div class="grid3">
    <div class="card"><h2>Status history</h2>${table([{ key: 'status_date', label: 'Date', fmt: 'date' }, { key: 'label', label: 'Status', render: (x) => badge(x.std_status, x.label) }, { key: 'raw_status', label: 'Original wording' }, { key: 'source', label: 'Source', render: (x) => `<span class="src">${esc(srcLabel(x.source))}</span>` }], d.history)}</div>
    <div class="card"><h2>Premium payments</h2>${table([{ key: 'paid_date', label: 'Date', fmt: 'date' }, { key: 'amount', label: 'Amount', fmt: 'money', num: 1 }, { key: 'status', label: 'Status', render: (x) => x.status === 'received' ? '<span class="badge b-good">✓ Received</span>' : `<span class="badge b-serious">! ${esc(x.status.replace(/_/g, ' '))}</span>` }, { key: 'source', label: 'Source', render: (x) => `<span class="src">${esc(srcLabel(x.source))}</span>` }], d.payments, { empty: d.carrierSnapshot?.provided?.includes('firstPremium') ? 'No payments reported by carrier.' : d.integrationType === 'manual_entry' ? 'No first-premium payment recorded from the portal yet.' : 'This carrier does not report payment information.' })}</div>
    <div class="card"><h2>Commissions</h2>${can('commissions.read') ? table([{ key: 'statement_date', label: 'Statement', fmt: 'date' }, { key: 'amount', label: 'Amount', fmt: 'money', num: 1 }, { key: 'kind', label: 'Type' }, { key: 'source', label: 'Source', render: (x) => `<span class="src">${esc(srcLabel(x.source))}</span>` }], d.commissions, { empty: d.carrierSnapshot?.provided?.includes('commissions') ? 'No commission statements yet.' : d.integrationType === 'manual_entry' ? 'Commissions are not part of portal check-ins.' : 'This carrier does not provide commission data through this integration.' }) : '<div class="muted">Not available for your role.</div>'}</div>
  </div>`;
  $('#refresh')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { const r = await api('POST', `/policies/${d.id}/refresh`, {}); toast(`Carrier sync complete: ${r.stats.matched ?? 0} records checked`); renderPolicy(id, { contact }); }
    catch (err) { toast(err.message, 6000); e.target.disabled = false; }
  });
  $('#reveal')?.addEventListener('click', () => renderPolicy(id, { contact: true }));
  const openEntry = () => { if (!$('#entrySlot').innerHTML) { $('#entrySlot').innerHTML = portalEntryForm(d); wireEntryForm(d, () => renderPolicy(id, { contact })); } $('#entrySlot').scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  $('#enterBtn')?.addEventListener('click', openEntry);
  if (enter && d.permissions.portalEntry) openEntry();
  $('#propose')?.addEventListener('click', async () => {
    try { const a = await api('POST', `/policies/${d.id}/propose-crm-update`, {}); $('#actionSlot').innerHTML = actionCard(a); wireActions($('#actionSlot'), () => renderPolicy(id, { contact })); }
    catch (err) { toast(err.message, 6000); }
  });
  page.querySelectorAll('[data-resolve]').forEach((b) => b.addEventListener('click', () => {
    const tr = b.closest('tr');
    if (tr.nextElementSibling?.classList.contains('resolve-row')) return;
    tr.insertAdjacentHTML('afterend', `<tr class="resolve-row"><td colspan="5"><div class="filters" style="margin:0">
      <select class="rs"><option value="crm_correct">The CRM value is correct (keep it)</option><option value="dismissed">Not an issue — dismiss</option></select>
      <input type="text" class="rn" placeholder="Required note, e.g. confirmed with carrier by phone" style="flex:1;min-width:240px">
      <button class="btn sm primary rgo">Save</button></div><div class="small muted">To change the CRM to the carrier's value, use “Propose CRM update”.</div></td></tr>`);
    const row = tr.nextElementSibling;
    row.querySelector('.rgo').addEventListener('click', async () => {
      try { await api('POST', `/discrepancies/${b.dataset.resolve}/resolve`, { resolution: row.querySelector('.rs').value, note: row.querySelector('.rn').value }); toast('Resolved and logged in the audit trail'); renderPolicy(id, { contact }); }
      catch (err) { toast(err.message, 6000); }
    });
  }));
  $('#docUp')?.addEventListener('click', async () => {
    const f = $('#docFile').files[0]; if (!f) return toast('Choose a file first');
    try { await api('POST', `/documents?policyId=${encodeURIComponent(d.id)}`, await f.arrayBuffer(), { raw: true, headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Filename': f.name } }); toast('Document stored (encrypted)'); renderPolicy(id, { contact }); }
    catch (err) { toast(err.message, 6000); }
  });
}

// ------------------------------------------------------------------ carrier portal check-ins (CSR enters what the portal shows)
const DECISION_OPTS = [['', '— none / not shown —'], ['approved_as_applied', 'Approved as applied'], ['rated', 'Approved — rated (other than applied)'], ['declined', 'Declined'], ['postponed', 'Postponed'],
  ['withdrawn', 'Withdrawn'], ['closed_incomplete', 'Closed as incomplete'], ['not_taken', 'Not taken'], ['canceled', 'Canceled / terminated']];
const REQ_STATUS_OPTS = [['outstanding', 'Outstanding'], ['in_review', 'In review at carrier'], ['received', 'Received'], ['waived', 'Waived']];
const REQ_CAT_OPTS = [['', 'Auto-detect'], ['aps', 'APS'], ['medical_records', 'Medical records'], ['exam', 'Paramedical exam'], ['labs', 'Labs'], ['phone_interview', 'Phone interview'],
  ['signature', 'Signature / form'], ['initial_premium', 'Initial premium'], ['financial', 'Financial'], ['amendment', 'Amendment / delivery'], ['other', 'Other']];
const RESP_OPTS = [['', '—'], ['client', 'Client'], ['agent', 'Agent'], ['physician', 'Physician'], ['carrier', 'Carrier']];
const opts = (list, v) => list.map(([k, l]) => `<option value="${esc(k)}" ${String(v ?? '') === k ? 'selected' : ''}>${esc(l)}</option>`).join('');
const day10 = (v) => (v ? String(v).slice(0, 10) : '');

function reqRow(r = {}) {
  return `<div class="req-row"><input type="text" data-r="description" value="${esc(r.description || '')}" placeholder="Requirement, as worded in the portal">
    <select data-r="status">${opts(REQ_STATUS_OPTS, r.status || 'outstanding')}</select><select data-r="category">${opts(REQ_CAT_OPTS, r.categorySource === 'entered_by_staff' ? r.category : '')}</select>
    <select data-r="responsible">${opts(RESP_OPTS, r.responsible || '')}</select><button type="button" class="btn sm" data-rmreq title="Not listed in the portal any more">✕</button></div>`;
}

function portalEntryForm(d) {
  const F = Object.fromEntries(d.fields.map((f) => [f.key, f]));
  const val = (k) => (F[k]?.state === 'reported' || F[k]?.state === 'unknown' ? F[k]?.value ?? '' : F[k]?.value ?? '');
  const statuses = Object.entries(state.me.statusLabels).filter(([k]) => k !== 'UNMAPPED');
  const reqs = (d.carrierRequirements || []).filter((r) => r.status !== 'no_longer_listed');
  const txt = (k, label, v, type = 'text') => `<div><label for="pe_${k}">${label}</label><input type="${type}" id="pe_${k}" data-k="${k}" data-orig="${esc(v)}" value="${esc(v)}"></div>`;
  const area = (k, label, v, ph = '') => `<div class="wide"><label for="pe_${k}">${label}</label><textarea id="pe_${k}" data-k="${k}" data-orig="${esc(v)}" placeholder="${esc(ph)}">${esc(v)}</textarea></div>`;
  return `<form class="card entry" id="entryForm" novalidate>
    <h2>✎ Update from the ${esc(d.carrier)} agent portal <span class="hint">record what the portal shows right now — saved with your name and the time</span><span class="right"><button type="button" class="btn sm" id="entryClose">Close</button></span></h2>
    <div class="alertbox info">Open the ${esc(d.carrier)} agent portal, look up ${esc(d.client)}${F.application_number?.value ? ` (app ${esc(F.application_number.value)})` : ''}, and copy what you see. Change only what differs — fields you leave as they are keep their current source and date. Never type your own reading of a decision: paste the carrier's words.</div>
    <h3>Status</h3>
    <div class="fgrid">
      <div><label for="pe_statusRaw">Status exactly as the portal shows it <span class="req-mark">*</span></label><input type="text" id="pe_statusRaw" value="${esc(d.status.carrierRaw || '')}" placeholder="e.g. Pending - Underwriting" required></div>
      <div><label for="pe_stdStatus">Matching standard status <span class="req-mark">*</span></label><select id="pe_stdStatus">${statuses.map(([k, l]) => `<option value="${k}" ${k === d.status.std ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>
      ${txt('statusDate', 'Status date in the portal (if shown)', '', 'date')}
      <div><label for="pe_decisionType">Decision type</label><select id="pe_decisionType" data-k="decisionType" data-orig="${esc(d.decision?.type || '')}">${opts(DECISION_OPTS, d.decision?.type || '')}</select></div>
    </div>
    <div class="small muted" id="stdHint" style="margin-top:6px"></div>
    <h3>Policy details</h3>
    <div class="fgrid">
      ${txt('policyNumber', 'Policy number', val('policy_number'))}${txt('applicationNumber', 'Application number', val('application_number'))}
      ${txt('underwritingClass', 'Underwriting class / rate class', val('underwriting_class'))}${txt('issueDate', 'Issue date', day10(val('issue_date')), 'date')}
      ${txt('effectiveDate', 'Effective date', day10(val('effective_date')), 'date')}${txt('deliveryDate', 'Delivery date', day10(val('delivery_date')), 'date')}
    </div>
    <h3>Payments</h3>
    <div class="fgrid">
      <div><label for="pe_fpStatus">Does the portal show the first premium?</label><select id="pe_fpStatus" data-orig="${esc(F.first_premium_status?.value || '')}">${opts([['', '— not shown / not checked —'], ['received', 'Received'], ['not_received', 'Not received']], F.first_premium_status?.value || '')}</select></div>
      <div><label for="pe_fpDate">Received date</label><input type="date" id="pe_fpDate"></div>
      <div><label for="pe_fpAmount">Amount</label><input type="number" id="pe_fpAmount" min="0" step="0.01"></div>
      <div><label for="pe_premiumStatus">Ongoing premium (after issue)</label><select id="pe_premiumStatus" data-k="premiumStatus" data-orig="${esc(F.premium_status?.value || '')}">${opts([['', '— not shown / not checked —'], ['current', 'Current / paid up'], ['grace_period', 'In grace period'], ['past_due', 'Past due'], ['lapsed', 'Lapsed']], F.premium_status?.value || '')}</select></div>
      ${txt('paidToDate', 'Paid-to date', day10(val('paid_to_date')), 'date')}
    </div>
    <h3>Carrier's own words</h3>
    ${area('decisionReason', 'Decline / postpone / rating reason — verbatim from the portal or decision letter', val('decision_reason'), 'Paste the carrier’s wording. Leave blank if the portal gives no reason.')}
    ${area('actionRequired', 'Action the carrier says is required', val('action_required'))}
    ${area('cancellationReason', 'Cancellation / lapse reason (verbatim)', val('cancellation_reason'))}
    ${area('withdrawalReason', 'Withdrawal / not-taken reason (verbatim)', val('withdrawal_reason'))}
    <h3>Requirements listed in the portal</h3>
    <label class="chk"><input type="checkbox" id="pe_reqOn" ${reqs.length || ['PENDING_UW', 'REQUIREMENTS_NEEDED', 'APP_SUBMITTED', 'APPROVED'].includes(d.status.std) ? 'checked' : ''}> I checked the requirements list in the portal — save this list</label>
    <div id="reqBox" style="margin-top:8px">
      <div class="req-row req-head"><span>Requirement</span><span>Status</span><span>Category</span><span>Who acts</span><span></span></div>
      <div id="reqRows">${reqs.map(reqRow).join('')}</div>
      <button type="button" class="btn sm" id="addReq">＋ Add requirement</button>
      <div class="small muted" style="margin-top:6px">A requirement you remove is kept in the history as “no longer listed by carrier”.</div>
    </div>
    <div class="foot"><button class="btn primary" type="submit" id="entrySave">Save portal check-in</button><span class="small muted">Saved as <b>${esc(state.me.user.name)}</b> · ${esc(new Date().toLocaleString())}. The CRM is not changed — differences show under “CRM vs carrier”.</span><span id="entryErr" class="badge b-crit" hidden></span></div>
  </form>`;
}

function wireEntryForm(d, done) {
  const f = $('#entryForm');
  const hint = () => {
    const s = $('#pe_stdStatus').value;
    const h = { PENDING_UW: 'If the portal lists any outstanding requirement, this is saved as “Additional Requirements Needed”.', ISSUED: 'If the portal shows the first premium as not received, this is saved as “Issued Not Paid”. Paid / In Force only when the portal says the policy is in force.',
      PAID_IN_FORCE: 'Choose this only when the portal shows the policy active / in force — not just issued or paid.', DECLINED: 'Paste the carrier’s reason below, or leave it blank — the system will say the carrier gave no reason rather than guess.' }[s];
    $('#stdHint').textContent = h || '';
  };
  hint();
  $('#pe_stdStatus').addEventListener('change', hint);
  f.addEventListener('input', (e) => { if (e.target.dataset.orig !== undefined) e.target.classList.toggle('changed', e.target.value !== e.target.dataset.orig); });
  $('#entryClose').addEventListener('click', () => { $('#entrySlot').innerHTML = ''; });
  $('#addReq').addEventListener('click', () => { $('#reqRows').insertAdjacentHTML('beforeend', reqRow()); $('#reqRows').lastElementChild.querySelector('input').focus(); });
  $('#reqRows').addEventListener('click', (e) => { const b = e.target.closest('[data-rmreq]'); if (b) b.closest('.req-row').remove(); });
  const syncReq = () => { $('#reqBox').style.opacity = $('#pe_reqOn').checked ? 1 : 0.45; };
  $('#pe_reqOn').addEventListener('change', syncReq); syncReq();
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#entryErr'); err.hidden = true;
    const body = { statusRaw: $('#pe_statusRaw').value.trim(), stdStatus: $('#pe_stdStatus').value };
    if (!body.statusRaw) { err.textContent = 'Copy the status exactly as the portal shows it.'; err.hidden = false; $('#pe_statusRaw').focus(); return; }
    f.querySelectorAll('[data-k]').forEach((el) => { if (el.value.trim() !== el.dataset.orig.trim() && el.value.trim() !== '') body[el.dataset.k] = el.value.trim(); });
    if ($('#pe_statusDate').value) body.statusDate = $('#pe_statusDate').value;
    const fp = $('#pe_fpStatus').value;
    if (fp) body.firstPremium = { status: fp, date: $('#pe_fpDate').value || null, amount: $('#pe_fpAmount').value };
    if ($('#pe_reqOn').checked) {
      body.requirements = [...$('#reqRows').querySelectorAll('.req-row')].map((row) => Object.fromEntries([...row.querySelectorAll('[data-r]')].map((x) => [x.dataset.r, x.value.trim() || undefined])))
        .filter((r) => r.description);
    }
    $('#entrySave').disabled = true;
    try {
      await api('POST', `/policies/${encodeURIComponent(d.id)}/carrier-entry`, body);
      toast(`Portal check-in saved for ${d.client}. Source: ${d.carrier} portal · entered by ${state.me.user.name}.`, 5000);
      done();
    } catch (ex) { err.textContent = ex.message; err.hidden = false; $('#entrySave').disabled = false; }
  });
}

async function renderCheckins() {
  const days = state.me.portalCheckDays;
  const page = shell('checkins', 'Portal check-ins', `Open cases not checked in the carrier's agent portal for ${days}+ days, oldest first. The carriers have no data connection, so these statuses are only as current as the last check-in.`);
  const d = await api('GET', '/portal-checks');
  if (!d.total) { page.innerHTML = `<div class="card"><div class="empty">✓ Every open case has been checked in the last ${days} days.</div></div>`; return; }
  const cols = [
    { key: 'client', label: 'Client' }, { key: 'agent', label: 'Agent' },
    { key: 'policyNumber', label: 'Policy / app #', render: (r) => esc(r.policyNumber || (r.applicationNumber ? `App ${r.applicationNumber}` : '—')) },
    { key: 'statusLabel', label: 'Status on file' },
    { key: 'carrierStatus', label: 'Portal wording last time', render: (r) => (r.carrierStatus ? `“${esc(r.carrierStatus)}”` : '<span class="muted">—</span>') },
    { key: 'lastPortalCheck', label: 'Last checked', render: (r) => (r.lastPortalCheck ? `${ago(r.lastPortalCheck)}${r.daysSinceCheck > days * 3 ? ' <span class="badge b-warn">! overdue</span>' : ''}` : '<span class="badge b-serious">Never</span>') },
    { key: 'openRequirements', label: 'Open reqs', num: 1, render: (r) => (r.openRequirements ? `<span class="badge b-warn">! ${r.openRequirements}</span>` : '<span class="muted">0</span>') },
    { key: 'id', label: '', render: (r) => `<a class="btn sm primary" href="#/policy/${esc(r.id)}?enter=1">Record check-in</a>` },
  ];
  page.innerHTML = `<div class="alertbox info">Faster: if a carrier's portal offers a pending or in-force report, <a href="#/reports">upload it</a> to update all its cases at once. Carrier emails are read automatically on <a href="#/emails">Carrier Emails</a>.</div><div class="filters"><span class="muted small">${num(d.total)} case${d.total === 1 ? '' : 's'} across ${d.groups.length} carrier${d.groups.length === 1 ? '' : 's'} · grouped by carrier so you can work one portal at a time</span>
      <span class="right" style="margin-left:auto">${d.groups.map((g) => `<a class="btn sm" href="#ck-${esc(g.carrierCode)}" data-jump="${esc(g.carrierCode)}">${esc(g.carrier)} <b>${g.rows.length}</b></a>`).join(' ')}</span></div>
    ${d.groups.map((g) => `<div class="card" id="ck-${esc(g.carrierCode)}"><h2>${esc(g.carrier)} <span class="badge b-info">${g.rows.length} due</span><span class="hint">sign in to the ${esc(g.carrier)} agent portal with your own login</span></h2>
      ${table(cols, g.rows, { onRow: (r) => `#/policy/${r.id}?enter=1` })}</div>`).join('')}`;
  wireRows(page);
  page.querySelectorAll('[data-jump]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); $('#ck-' + a.dataset.jump).scrollIntoView({ behavior: 'smooth' }); }));
}

// ------------------------------------------------------------------ carrier report uploads
const CHANGE = { update: ['info', 'Will update'], adverse: ['crit', 'Closes the case'], same: ['muted', 'No change'], backward: ['warn', 'Earlier stage'], unknown_status: ['warn', 'Status not recognized'], unmatched: ['muted', 'No matching policy'] };
async function renderReports() {
  const page = shell('reports', 'Carrier reports', 'Upload a pending or in-force report downloaded from a carrier\'s agent portal. Every matching case is updated at once, after you check the preview.');
  const carriers = (state.me.carriers || []).filter((c) => c.manual);
  page.innerHTML = `<div class="card"><h2>Upload a report</h2>
    <div class="filters"><select id="repCarrier"><option value="">Carrier…</option>${carriers.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select>
      <input type="file" id="repFile" accept=".csv,.xlsx"><button class="btn primary sm" id="repGo">Preview</button><span id="repMsg" class="small"></span></div>
    <p class="small muted">In the carrier's agent portal, download the pending business (or in-force / book of business) report as Excel or CSV. The first time, check the columns and any status the app doesn't recognize; it remembers them for that carrier.${state.me.demoMode ? ' <b>Demo:</b> <a href="#" id="repSample">download a made-up sample report</a> for the chosen carrier.' : ''}</p></div>
    <div id="repOut"></div>`;
  const msg = (t) => { $('#repMsg').textContent = t; };
  $('#repSample')?.addEventListener('click', (e) => { e.preventDefault(); const c = $('#repCarrier').value; if (!c) return msg('Choose the carrier first.'); location.href = `/api/reports/sample/${encodeURIComponent(c)}`; });
  $('#repGo').addEventListener('click', async () => {
    const c = $('#repCarrier').value, f = $('#repFile').files[0];
    if (!c) return msg('Choose the carrier first.'); if (!f) return msg('Choose the report file.');
    msg('Reading…');
    try { const p = await api('POST', '/reports/preview', await f.arrayBuffer(), { raw: true, headers: { 'Content-Type': 'application/octet-stream', 'X-Carrier-Id': c, 'X-Filename': f.name } }); msg(''); showPreview(p); }
    catch (e) { msg(e.message); }
  });
}
function showPreview(p) {
  const out = $('#repOut');
  const st = Object.entries(state.me.statusLabels).filter(([k]) => k !== 'UNMAPPED');
  const sm = { ...p.statusMap };
  const n = (k) => p.counts[k] || 0;
  out.innerHTML = `<div class="card"><h2>${esc(p.carrier)} · ${esc(p.filename || 'report')} <span class="hint">${p.rows.length} rows · nothing has changed yet</span></h2>
    <div class="kpis k5">${[['Will update', n('update') + n('adverse')], ['No change', n('same')], ['Need a status', n('unknown_status')], ['Earlier stage (skipped)', n('backward')], ['No matching policy', n('unmatched')]]
      .map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="v">${num(v)}</div></div>`).join('')}</div>
    <details ${p.remembered ? '' : 'open'}><summary class="small"><b>Columns</b> ${p.remembered ? '(remembered from last time)' : '— check these the first time'}</summary>
      <div class="crmform" style="margin-top:8px">${Object.entries(p.fields).map(([k, l]) => `<label>${esc(l)}<select data-map="${k}"><option value="">— not in this report —</option>${p.headers.map((h) => `<option ${p.mapping[k] === h ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select></label>`).join('')}</div></details>
    ${p.unknownStatuses.length ? `<div class="alertbox warn" style="margin-top:10px"><b>Statuses the app doesn't recognize.</b> Choose what each means once; it's remembered for ${esc(p.carrier)}.
      <div class="crmform" style="margin-top:8px">${p.unknownStatuses.map((u) => `<label>“${esc(u)}”<select data-sm="${esc(u.toLowerCase())}"><option value="">— choose —</option>${st.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select></label>`).join('')}</div></div>` : ''}
    <div class="filters" style="margin-top:10px"><button class="btn sm" id="repRe">Update preview</button><button class="btn primary sm" id="repApply">Update ${num(p.rows.filter((r) => r.include).length)} cases</button><span id="repMsg2" class="small"></span></div>
    <div class="tbl-wrap">${table([
      { key: 'include', label: '', render: (r) => (['update', 'adverse', 'backward'].includes(r.change) ? `<input type="checkbox" data-row="${r.rowNo}" ${r.include ? 'checked' : ''}>` : '') },
      { key: 'ref', label: 'Policy / app #' }, { key: 'insured', label: 'Name in report', render: (r) => esc(r.insured || '—') },
      { key: 'policy', label: 'Matched policy', render: (r) => (r.policy ? `<a href="#/policy/${esc(r.policy.id)}">${esc(r.policy.client)}</a>` : '<span class="muted">—</span>') },
      { key: 'now', label: 'Status now', render: (r) => (r.policy ? badge(r.policy.status) : '') },
      { key: 'rawStatus', label: 'Report says', render: (r) => `“${esc(r.rawStatus)}”${r.newStatus ? `<br>${badge(r.newStatus)}${r.guessed ? ' <span class="muted small">(read by the app)</span>' : ''}` : ''}${r.note ? `<br><span class="muted small">${esc(r.note)}</span>` : ''}${r.requirements ? `<br><span class="small">${esc(r.requirements)}</span>` : ''}` },
      { key: 'change', label: 'Result', render: (r) => `<span class="badge b-${CHANGE[r.change][0]}">${CHANGE[r.change][1]}</span>` },
    ], p.rows)}</div></div>`;
  const msg = (t) => { $('#repMsg2').textContent = t; };
  const current = () => {
    const mapping = {}; out.querySelectorAll('[data-map]').forEach((s) => { if (s.value) mapping[s.dataset.map] = s.value; });
    out.querySelectorAll('[data-sm]').forEach((s) => { if (s.value) sm[s.dataset.sm] = s.value; });
    return { mapping, statusMap: sm };
  };
  $('#repRe').addEventListener('click', async () => { try { showPreview({ ...p, ...(await api('POST', `/reports/${p.token}/preview`, current())), remembered: p.remembered }); } catch (e) { msg(e.message); } });
  $('#repApply').addEventListener('click', async () => {
    const include = [...out.querySelectorAll('[data-row]:checked')].map((c) => Number(c.dataset.row));
    if (!include.length) return msg('No rows selected.');
    if (p.rows.some((r) => include.includes(r.rowNo) && r.change === 'adverse') && !confirm('Some selected rows close a case (declined, withdrawn, canceled…). Record them?')) return;
    msg('Updating…');
    try {
      const r = await api('POST', `/reports/${p.token}/apply`, { ...current(), include });
      out.innerHTML = `<div class="card"><h2>✓ ${esc(r.carrier)}: ${num(r.updated)} case${r.updated === 1 ? '' : 's'} updated</h2>
        <p>${num(r.skipped)} row(s) left unchanged${r.failed ? `, <b>${r.failed} could not be recorded</b>: ${r.errors.map((e) => `row ${e.rowNo}: ${esc(e.error)}`).join('; ')}` : ''}. Each updated case shows “${esc(r.carrier)} report — uploaded by ${esc(state.me.user.name)}” as its source.</p>
        ${r.unmatched.length ? `<p class="small"><b>No matching policy for ${r.unmatched.length} row(s)</b> — check whether these cases exist in ${esc(state.me.crmName)}: ${r.unmatched.map((u) => `${esc(u.ref)} (${esc(u.insured || '?')})`).join(', ')}</p>` : ''}</div>`;
      toast('Report applied');
    } catch (e) { msg(e.message); }
  });
}

// ------------------------------------------------------------------ carrier emails
async function refreshMe() { try { state.me = await api('GET', '/auth/me'); } catch { /* signed out */ } }
const PREM_LABEL = { current: 'Current', grace_period: 'Grace period', past_due: 'Past due', lapsed: 'Lapsed' };
const OUTCOME = { applied: ['good', '✓ Recorded automatically'], confirmed: ['good', '✓ Confirmed'], needs_review: ['warn', '! Needs review'], dismissed: ['muted', 'Dismissed'], no_update: ['muted', 'No update'] };
async function renderEmails() {
  const page = shell('emails', 'Carrier emails', 'Carrier status emails, read automatically. Clear updates are recorded on the policy; anything uncertain or adverse waits here for a person.');
  const d = await api('GET', '/emails');
  const c = d.counts, review = d.emails.filter((e) => e.outcome === 'needs_review'), rest = d.emails.filter((e) => e.outcome !== 'needs_review');
  const mb = d.mailbox;
  const mbLine = mb.connected
    ? `Checking <b>${esc(mb.user)}</b> every ${mb.everyMinutes} minutes${mb.lastCheck ? ` · last check ${ago(mb.lastCheck.at)}: ${esc(mb.lastCheck.message || '')}` : ''}${mb.enabled ? '' : ' · <b>paused</b>'}`
    : d.demoMode ? 'Demo: these are made-up sample emails. Paste or upload one to try it. A real mailbox is connected on your live setup.'
      : `No tracking mailbox connected yet.${d.canManage ? ' <a href="#/integrations">Set it up in Integrations</a>.' : ' Ask an administrator to set it up.'}`;
  const st = Object.entries(state.me.statusLabels).filter(([k]) => k !== 'UNMAPPED');
  const card = (e) => {
    const dec = e.decision || {};
    const opts = [e.policy, ...e.candidates].filter(Boolean);
    return `<div class="card email-card" data-email="${e.id}"><h2>${esc(e.subject || '(no subject)')}<span class="right"><span class="badge b-warn">! Needs review</span></span></h2>
      <div class="small muted">${esc(e.from || '')} · ${fmtDate(e.receivedAt)} · ${esc(e.carrier || 'carrier not recognized')}</div>
      <div class="alertbox warn" style="margin:8px 0">${esc(e.reason || '')}</div>
      ${(dec.evidence || []).length ? `<div class="quote">${dec.evidence.map((q) => `“${esc(q)}”`).join('<br>')}<div class="small muted">the email's own words</div></div>` : ''}
      <div class="crmform" style="margin-top:10px">
        <label>Policy this email is about<select data-f="policyId"><option value="">— choose —</option>${opts.map((p) => `<option value="${esc(p.id)}" ${p.id === e.policy?.id ? 'selected' : ''}>${esc(p.client)} · ${esc(p.carrier)} · ${esc(p.number || '')} (${esc(p.statusLabel)})</option>`).join('')}</select>
          ${!e.policy && e.candidates.length ? `<div class="small" style="margin-top:4px">Suggested from the client name in the email: ${e.candidates.map((p) => `<b>${esc(p.client)}</b> (${esc(p.carrier)}, ${esc(p.statusLabel)})`).join(', ')}. Check it before recording.</div>` : ''}
          <input data-f="search" placeholder="…or search client name or policy #" style="margin-top:6px"><div data-f="results" class="small"></div></label>
        <label>Status the email shows<select data-f="stdStatus"><option value="">— choose —</option>${st.map(([k, l]) => `<option value="${k}" ${k === dec.stdStatus ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <label>Premium<select data-f="premiumStatus"><option value="">No change</option>${Object.entries(PREM_LABEL).map(([k, l]) => `<option value="${k}" ${k === dec.premiumStatus ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Carrier's wording (kept as the original status)<input data-f="statusRaw" value="${esc(dec.statusRaw || '')}"></label>
      </div>
      <div class="filters" style="margin-top:10px"><button class="btn primary sm" data-do="confirm">Record on policy</button><button class="btn sm" data-do="dismiss">Dismiss</button><button class="btn sm" data-do="body">Show email</button><span class="small" data-f="msg"></span></div>
      <pre class="email-body" hidden></pre></div>`;
  };
  page.innerHTML = `
    <div class="kpis k5">${[['Needs review', c.needs_review || 0, 'warn'], ['Recorded automatically', c.applied || 0, 'good'], ['Confirmed by staff', c.confirmed || 0, 'good'], ['No update', c.no_update || 0, 'muted'], ['Dismissed', c.dismissed || 0, 'muted']]
      .map(([l, n]) => `<div class="kpi"><div class="l">${l}</div><div class="v">${num(n)}</div></div>`).join('')}</div>
    <div class="card"><h2>Bring in emails <span class="hint">${mbLine}</span>${mb.connected && can('sync.run') ? '<span class="right"><button class="btn sm" id="mbCheck">Check mailbox now</button></span>' : ''}</h2>
      <div class="filters"><textarea id="paste" rows="4" placeholder="Paste a carrier email here (include the subject and the policy or application number)…" style="flex:1;min-width:300px"></textarea></div>
      <div class="filters"><button class="btn primary sm" id="pasteGo">Read pasted email</button><span class="muted small">or</span><input type="file" id="emlFile" accept=".eml,message/rfc822"><button class="btn sm" id="emlGo">Upload .eml file</button><span id="impMsg" class="small"></span></div></div>
    ${review.length ? review.map(card).join('') : '<div class="card"><div class="empty">✓ No carrier emails waiting for review.</div></div>'}
    <div class="card"><h2>Recent emails</h2>${table([
      { key: 'receivedAt', label: 'Received', render: (e) => `${fmtDate(e.receivedAt)}` },
      { key: 'subject', label: 'Email', render: (e) => `<b>${esc(e.subject || '(no subject)')}</b><br><span class="muted small">${esc(e.from || '')}</span>` },
      { key: 'policy', label: 'Policy', render: (e) => (e.policy ? `<a href="#/policy/${esc(e.policy.id)}">${esc(e.policy.client)}</a><br><span class="muted small">${esc(e.policy.carrier)} · ${esc(e.policy.number || '')}</span>` : '<span class="muted">—</span>') },
      { key: 'outcome', label: 'Result', render: (e) => `<span class="badge b-${OUTCOME[e.outcome][0]}">${OUTCOME[e.outcome][1]}</span>${e.decidedBy ? `<br><span class="muted small">by ${esc(e.decidedBy)}</span>` : ''}` },
      { key: 'decision', label: 'What it said', render: (e) => (e.decision?.stdStatus && ['applied', 'confirmed'].includes(e.outcome) ? `${badge(e.decision.stdStatus)}${e.decision.premiumStatus ? ' ' + esc(PREM_LABEL[e.decision.premiumStatus]) : ''}<br><span class="muted small">“${esc((e.decision.statusRaw || '').slice(0, 90))}”</span>` : `<span class="muted small">${esc(e.reason || '')}</span>`) },
    ], rest)}</div>`;
  const msg = (t) => { $('#impMsg').textContent = t; };
  const after = (r) => { toast(r.duplicate ? 'Already read this email' : { applied: 'Recorded on the policy', needs_review: 'Needs review — see below', no_update: r.reason || 'No update found' }[r.outcome] || 'Done'); refreshMe().then(renderEmails); };
  $('#pasteGo').addEventListener('click', async () => { msg('Reading…'); try { after(await api('POST', '/emails/import', { pasted: $('#paste').value })); } catch (e) { msg(e.message); } });
  $('#emlGo').addEventListener('click', async () => {
    const f = $('#emlFile').files[0]; if (!f) return msg('Choose a .eml file first.');
    msg('Reading…'); try { after(await api('POST', '/emails/import', await f.arrayBuffer(), { raw: true, headers: { 'Content-Type': 'message/rfc822' } })); } catch (e) { msg(e.message); }
  });
  $('#mbCheck')?.addEventListener('click', async () => { msg('Checking…'); try { const r = await api('POST', '/integrations/mailbox/check'); toast(r.message || 'Checked'); refreshMe().then(renderEmails); } catch (e) { msg(e.message); } });
  page.querySelectorAll('[data-email]').forEach((box) => {
    const id = box.dataset.email, f = (k) => box.querySelector(`[data-f="${k}"]`), out = (t) => { f('msg').textContent = t; };
    let timer;
    f('search').addEventListener('input', () => {
      clearTimeout(timer); const q = f('search').value.trim(); if (q.length < 2) { f('results').innerHTML = ''; return; }
      timer = setTimeout(async () => {
        const r = await api('GET', `/policies?q=${encodeURIComponent(q)}&limit=8`);
        f('results').innerHTML = (r.rows || []).map((p) => `<a href="#" data-pick="${esc(p.id)}" data-label="${esc(`${p.client} · ${p.carrier} · ${p.policyNumber || p.applicationNumber || ''} (${p.statusLabel})`)}">${esc(p.client)} · ${esc(p.carrier)} · ${esc(p.policyNumber || p.applicationNumber || '')}</a>`).join('<br>') || 'No match';
        f('results').querySelectorAll('[data-pick]').forEach((a) => a.addEventListener('click', (ev) => {
          ev.preventDefault(); const sel = f('policyId');
          if (![...sel.options].some((o) => o.value === a.dataset.pick)) sel.add(new Option(a.dataset.label, a.dataset.pick));
          sel.value = a.dataset.pick; f('results').innerHTML = ''; f('search').value = '';
        }));
      }, 250);
    });
    box.querySelector('[data-do="confirm"]').addEventListener('click', async () => {
      const body = { policyId: f('policyId').value, stdStatus: f('stdStatus').value, premiumStatus: f('premiumStatus').value || null, statusRaw: f('statusRaw').value };
      if (!body.policyId) return out('Choose the policy first.');
      if (!body.stdStatus) return out('Choose the status the email shows.');
      out('Recording…'); try { await api('POST', `/emails/${id}/confirm`, body); toast('Recorded on the policy'); refreshMe().then(renderEmails); } catch (e) { out(e.message); }
    });
    box.querySelector('[data-do="dismiss"]').addEventListener('click', async () => { try { await api('POST', `/emails/${id}/dismiss`, {}); toast('Dismissed'); refreshMe().then(renderEmails); } catch (e) { out(e.message); } });
    box.querySelector('[data-do="body"]').addEventListener('click', async (ev) => {
      const pre = box.querySelector('.email-body');
      if (!pre.hidden) { pre.hidden = true; ev.target.textContent = 'Show email'; return; }
      try { pre.textContent = (await api('GET', `/emails/${id}/body`)).body; pre.hidden = false; ev.target.textContent = 'Hide email'; } catch (e) { out(e.message); }
    });
  });
}

// ------------------------------------------------------------------ CRM update confirmation card
function actionCard(a) {
  return `<div class="action-card" data-action="${esc(a.id)}"><b>Proposed ${esc(state.me.crmName)} update — nothing has been written yet</b>
    <ul>${(a.lines || []).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
    ${a.conflicts ? `<div class="alertbox warn">${a.conflicts} of these overwrite a value the CRM currently disagrees on. The old value is kept in the change history.</div>` : ''}
    <div class="muted small" style="margin-bottom:8px">${esc(a.summary)}</div>
    <div class="act-btns"><button class="btn primary" data-decide="confirm">Confirm & write to CRM</button> <button class="btn" data-decide="reject">Reject</button></div></div>`;
}
function wireActions(root, after) {
  root.querySelectorAll('[data-decide]').forEach((b) => b.addEventListener('click', async () => {
    const card = b.closest('[data-action]');
    card.querySelectorAll('button').forEach((x) => { x.disabled = true; });
    try {
      const r = await api('POST', `/actions/${card.dataset.action}`, { decision: b.dataset.decide });
      const out = card.querySelector('.act-btns');
      if (r.status === 'rejected') out.innerHTML = '<span class="badge b-muted">Rejected — nothing was written.</span>';
      else if (r.status === 'executed') out.innerHTML = `<span class="badge b-good">✓ CRM updated and verified by read-back</span> <span class="small muted">${(r.result.fields || []).map((f) => esc(f.field || f)).join(', ')}</span>`;
      else out.innerHTML = `<span class="badge b-crit">✕ The CRM did not confirm the update${r.result?.error ? ': ' + esc(r.result.error) : ''}. Nothing is reported as updated.</span>`;
      if (after) setTimeout(after, 1200);
    } catch (err) { card.querySelector('.act-btns').innerHTML = `<span class="badge b-crit">${esc(err.message)}</span>`; }
  }));
}

// ------------------------------------------------------------------ assistant
const SUGGESTIONS = [
  "Show me everything that's going on in my agency", 'Why didn’t John’s application get approved?', 'Show all pending applications',
  'Which policies are issued but not paid?', 'Which policies are past due on premium?', 'Which applications have missing requirements?', 'Which agents have the most pending applications?',
  'How many policies were issued this month?', 'Show applications pending more than 14 days', 'Which records disagree between the CRM and the carrier?',
];
async function renderAssistant(params) {
  const ai = state.me.ai;
  const page = shell('assistant', 'AI Assistant', 'Ask in plain English. Answers come only from your CRM and carrier data, with sources.',
    `<span class="engine" title="${esc(ai.note || '')}">${ai.engine === 'claude' ? `Engine: Claude (${esc(ai.model)})` : 'Engine: built-in rules (AI provider not yet approved)'}</span> <button class="btn sm" id="newConv">New conversation</button>`);
  page.innerHTML = `<div class="chat">
    <div class="chat-main"><div class="msgs" id="msgs"></div>
      <div class="sugg" id="sugg"></div>
      <form class="composer" id="composer"><textarea id="msg" placeholder="e.g. Why didn't Maria Gomez's application get approved?" aria-label="Message"></textarea><button class="btn primary" type="submit">Send</button></form></div>
    <div class="chat-side">
      <div class="card"><h2>Recent conversations</h2><div class="convs" id="convs"><div class="muted small">Loading…</div></div></div>
      <div class="card"><h2>How answers work</h2><div class="small">
        <p><span class="tag official">Carrier</span> official carrier decisions and wording, quoted.</p>
        <p><span class="tag req">Requirement</span> items the carrier lists as outstanding.</p>
        <p><span class="tag interp">AI interpretation</span> clearly labeled inference — never a carrier decision.</p>
        <p><span class="tag suggest">Suggested</span> a next step for the agent or CSR to decide on.</p>
        <p class="muted">The assistant never makes underwriting decisions and never writes to the CRM without your confirmation.</p></div></div>
    </div></div>`;
  $('#newConv').addEventListener('click', () => { state.conv = { id: null, messages: [] }; drawMsgs(); });
  $('#composer').addEventListener('submit', (e) => { e.preventDefault(); send($('#msg').value); });
  $('#msg').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send($('#msg').value); } });
  $('#sugg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) send(b.textContent); });
  $('#msgs').addEventListener('click', (e) => {
    const c = e.target.closest('[data-say]'); if (c) { send(c.dataset.say); return; }
    if (e.target.closest('a,button')) return;
    const tr = e.target.closest('tr[data-href]'); if (tr) location.hash = tr.dataset.href;
  });
  api('GET', '/chat').then((list) => {
    $('#convs').innerHTML = list.length ? list.map((c) => `<a href="#" data-conv="${esc(c.id)}">${esc(c.title)}<div class="muted small">${ago(c.updated_at)}</div></a>`).join('') : '<div class="muted small">None yet.</div>';
    $('#convs').addEventListener('click', async (e) => {
      const a = e.target.closest('[data-conv]'); if (!a) return; e.preventDefault();
      const c = await api('GET', '/chat/' + a.dataset.conv);
      state.conv = { id: c.id, messages: c.transcript }; drawMsgs();
    });
  }).catch(() => {});
  drawMsgs();
  if (params.get('ask')) { history.replaceState(null, '', '#/assistant'); send(params.get('ask')); }
}
function drawMsgs(pending) {
  const box = $('#msgs'); if (!box) return;
  const msgs = state.conv.messages;
  box.innerHTML = msgs.length ? msgs.map(renderMsg).join('') : `<div class="empty">Ask anything about your agency's applications, policies, carriers and agents.<br>Try one of the questions below.</div>`;
  if (pending) box.insertAdjacentHTML('beforeend', `<div class="msg user"><div class="who">You</div><div class="bubble">${esc(pending)}</div></div><div class="msg assistant"><div class="bubble typing">Checking CRM and carrier data…</div></div>`);
  $('#sugg').innerHTML = msgs.length ? '' : SUGGESTIONS.map((s) => `<button type="button">${esc(s)}</button>`).join('');
  box.querySelectorAll('[data-action]').forEach((card) => wireActions(card.parentElement));
  box.scrollTop = box.scrollHeight;
}
function renderMsg(m) {
  if (m.role === 'user') return `<div class="msg user"><div class="who">You</div><div class="bubble">${esc(m.text)}</div></div>`;
  return `<div class="msg assistant"><div class="who">Assistant ${m.engine === 'claude' ? '· Claude' : '· built-in engine'}${m.at ? ' · ' + fmtDate(m.at) : ''}</div>
    <div class="bubble">${m.notice ? `<div class="alertbox warn">${esc(m.notice)}</div>` : ''}${md(m.text || '')}
      <div class="blocks">${(m.display || []).map(renderBlock).join('')}</div></div></div>`;
}
function renderBlock(b) {
  if (b.type === 'table') {
    if (b.kind === 'problems') return `<div><b>${esc(b.title)}</b> <span class="muted small">${num(b.total)} rows</span>${problemsTable(b.rows, 25)}</div>`;
    const cols = b.kind === 'policies' ? POLICY_COLS : b.columns.map((c) => ({ ...c, num: c.fmt === 'money' || /submitted|issued|paid|pending|declined|canceled|unpaid|policies/.test(c.key) && c.key !== 'name' }));
    const onRow = b.kind === 'policies' || b.kind === 'discrepancies' ? (r) => `#/policy/${r.id}` : b.kind === 'clients' ? (r) => `#/policies?q=${encodeURIComponent(r.name)}` : null;
    const rows = b.kind === 'clients' ? b.rows.map((r) => ({ ...r, id: r.id || r.name })) : b.rows;
    return `<div><b>${esc(b.title)}</b> <span class="muted small">${num(b.total)} ${b.total === 1 ? 'row' : 'rows'}${b.truncated ? ' (first shown)' : ''}${onRow ? ' · click a row to open the record' : ''}</span>${b.note ? `<div class="muted small">${esc(b.note)}</div>` : ''}${table(cols, rows, { onRow, max: 25 })}</div>`;
  }
  if (b.type === 'kpis') {
    const o = b.overview;
    const k = (l, v, href) => `<a class="kpi" href="${href}"><div class="l">${l}</div><div class="v">${v}</div></a>`;
    return `<div class="kpis">${k('Submitted · ' + esc(o.range.label), num(o.submitted), '#/policies?dateField=submitted&range=this_month')}${k('Issued', num(o.issued), '#/policies?dateField=issued&range=this_month')}${k('Pending now', num(o.pendingNow), '#/policies?group=pending')}
      ${k('Outstanding requirements', num(o.outstandingRequirementsNow), '#/policies?hasReq=1')}${k('Issued, not paid', num(o.issuedUnpaidNow), '#/policies?status=ISSUED_NOT_PAID')}${k('CRM differences', num(o.discrepanciesNow), '#/discrepancies')}</div>${b.scopeNote ? `<div class="muted small">${esc(b.scopeNote)}</div>` : ''}`;
  }
  if (b.type === 'policy') {
    const d = b.detail;
    const pn = d.fields.find((f) => f.key === 'policy_number')?.value || d.fields.find((f) => f.key === 'application_number')?.value;
    return `<div class="card" style="margin:0"><h2>${esc(d.client)} · ${esc(d.carrier)} · ${esc(pn || '')} ${badge(d.status.std, d.status.label)}<span class="right"><a class="btn sm" href="#/policy/${esc(d.id)}">Open full record</a></span></h2>
      <div class="small muted" style="margin-bottom:8px">Carrier wording “${esc(d.status.carrierRaw || '—')}” · ${esc(srcLabel(d.status.source))} · as of ${fmtDate(d.status.asOf)} · Agent ${esc(d.agent)}</div>${stmtPanels(d, { compact: true })}</div>`;
  }
  if (b.type === 'clarify') return `<div class="clarify"><div style="margin-bottom:6px"><b>${esc(b.question)}</b></div>${b.options.map((o) => `<button class="btn" data-say="${esc(o.value)}">${esc(o.label)}</button>`).join('')}</div>`;
  if (b.type === 'action') return actionCard(b.action);
  return '';
}
async function send(text) {
  text = (text || '').trim(); if (!text) return;
  $('#msg').value = '';
  drawMsgs(text);
  try {
    const r = await api('POST', '/chat', { conversationId: state.conv.id, message: text });
    state.conv.id = r.conversationId;
    state.conv.messages.push({ role: 'user', text }, r);
  } catch (e) { state.conv.messages.push({ role: 'user', text }, { role: 'assistant', text: `Sorry — ${e.message}`, display: [] }); }
  drawMsgs();
}

// ------------------------------------------------------------------ needs attention
async function renderAttention(params) {
  const kind = params.get('kind') || 'all';
  const page = shell('attention', 'Needs attention', 'Unsuccessful or delayed applications with the carrier’s own reasons');
  const kinds = [['all', 'Everything'], ['declined', 'Declined'], ['postponed', 'Postponed'], ['withdrawn', 'Withdrawn / not taken'], ['requirements', 'Waiting on requirements'], ['aps', 'APS'], ['medical_records', 'Medical records'], ['signature', 'Signatures'], ['financial', 'Financial docs'], ['initial_premium', 'Initial premium'], ['stalled', 'Pending too long'], ['unpaid', 'Issued not paid'], ['premium_behind', 'Premium behind'], ['rated', 'Approved with rating']];
  page.innerHTML = `<div class="tabs">${kinds.map(([k, l]) => `<a href="#/attention?kind=${k}" class="${k === kind ? 'on' : ''}">${l}</a>`).join('')}</div><div id="res" class="card"><div class="empty">Loading…</div></div>`;
  try {
    const rows = await api('GET', '/problems?kind=' + kind);
    $('#res').innerHTML = `<div class="muted small" style="margin-bottom:8px">${rows.length} record${rows.length === 1 ? '' : 's'}${kind === 'all' ? ' · declines, withdrawals and not-taken from the last 30 days; open cases of any age' : ''}. “Carrier gave no reason” means the carrier did not provide one — the system does not guess.</div>` + problemsTable(rows);
    wireRows($('#res'));
  } catch (e) { $('#res').innerHTML = `<div class="alertbox crit">${esc(e.message)}</div>`; }
}

// ------------------------------------------------------------------ discrepancies
async function renderDiscrepancies(params) {
  const st = params.get('status') || 'open';
  const kind = params.get('kind') || '';
  const page = shell('discrepancies', 'CRM vs carrier', `Differences between ${esc(state.me.crmName)} and carrier data. Nothing is overwritten without review and an audit trail.`);
  page.innerHTML = `<div class="tabs">${[['open', 'Open'], ['resolved', 'Resolved']].map(([k, l]) => `<a href="#/discrepancies?status=${k}" class="${k === st ? 'on' : ''}">${l}</a>`).join('')}</div>
    <div class="filters"><label>Type <select id="kindSel"><option value="">All types</option><option value="conflict" ${kind === 'conflict' ? 'selected' : ''}>Conflicts (CRM and carrier disagree)</option><option value="crm_behind" ${kind === 'crm_behind' ? 'selected' : ''}>CRM behind carrier</option><option value="crm_missing" ${kind === 'crm_missing' ? 'selected' : ''}>Missing in CRM</option></select></label></div>
    <div class="card" id="res"><div class="empty">Loading…</div></div>`;
  $('#kindSel').addEventListener('change', (e) => { location.hash = `#/discrepancies?status=${st}${e.target.value ? '&kind=' + e.target.value : ''}`; });
  try {
    let rows = await api('GET', '/discrepancies?status=' + st);
    if (kind) rows = rows.filter((r) => r.kind === kind);
    const canW = can('crm.write');
    $('#res').innerHTML = `<div class="muted small" style="margin-bottom:8px">${rows.length} record${rows.length === 1 ? '' : 's'}. <b>Conflict</b>: both systems have different values. <b>CRM behind</b>: carrier has progressed further. <b>Missing in CRM</b>: carrier has a value the CRM lacks.</div>` +
      table([{ key: 'client', label: 'Client · Policy #', render: (r) => `<b>${esc(r.client)}</b><div class="small muted">${esc(r.policy_number || 'App ' + (r.application_number || ''))}</div>` },
        { key: 'carrier', label: 'Carrier · Agent', render: (r) => `${esc(r.carrier)}<div class="small muted">${esc(r.agent)}</div>` },
        { key: 'fieldLabel', label: 'Field' }, { key: 'kind', label: 'Type' }, { key: 'crmDisplay', label: 'CRM says' }, { key: 'carrierDisplay', label: 'Carrier says' },
        { key: 'carrier_source', label: 'Source · detected', render: (r) => `<span class="src">${esc(srcLabel(r.carrier_source))}<br>${fmtDay(r.detected_at)}</span>` },
        ...(st === 'resolved' ? [{ key: 'resolution_note', label: 'Resolution' }] : canW ? [{ key: 'a', label: '', render: (r) => `<button class="btn sm" data-propose="${esc(r.policy_id)}">Fix CRM…</button>` }] : [])],
      rows.map((r) => ({ ...r, id: r.policy_id })), { onRow: (r) => `#/policy/${r.policy_id}`, empty: st === 'open' ? 'No open differences — CRM and carriers agree.' : 'Nothing resolved yet.' });
    wireRows($('#res'));
    $('#res').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-propose]'); if (!b) return;
      try {
        const a = await api('POST', `/policies/${b.dataset.propose}/propose-crm-update`, {});
        const tr = b.closest('tr'); tr.insertAdjacentHTML('afterend', `<tr><td colspan="10">${actionCard(a)}</td></tr>`);
        wireActions(tr.nextElementSibling, () => renderDiscrepancies(params));
      } catch (err) { toast(err.message, 6000); }
    });
  } catch (e) { $('#res').innerHTML = `<div class="alertbox crit">${esc(e.message)}</div>`; }
}

// ------------------------------------------------------------------ notifications
async function renderNotifications() {
  const page = shell('notifications', 'Notifications', 'Alerts about your book of business — scoped to what you are allowed to see', `<button class="btn sm" id="markAll">Mark all read</button>`);
  const [n, p] = await Promise.all([api('GET', '/notifications'), api('GET', '/notifications/prefs')]);
  page.innerHTML = `<div class="grid2">
    <div class="card"><h2>Inbox <span class="hint">${n.unread} unread</span></h2>
      ${n.items.length ? n.items.map((x) => `<div class="notif ${x.read_at ? '' : 'unread'}"><div><div class="t">${x.read_at ? '' : '● '}${esc(x.title)}</div><div class="small muted">${esc(x.body || '')} ${x.policy_id ? `· <a href="#/policy/${esc(x.policy_id)}" data-nid="${x.id}">Open record</a>` : ''}</div></div><div class="when">${ago(x.created_at)}</div></div>`).join('') : '<div class="empty">No notifications.</div>'}
    </div>
    <div class="card"><h2>Preferences <span class="hint">choose how you’re alerted for each event</span></h2>
      <div class="tbl-wrap"><table class="t"><thead><tr><th>Event</th><th>In-app</th><th>Email ${p.channels.email ? '' : '<span class="muted small">(not configured)</span>'}</th><th>SMS ${p.channels.sms ? '' : '<span class="muted small">(not configured)</span>'}</th></tr></thead><tbody>
      ${Object.entries(p.events).map(([k, e]) => `<tr><td>${esc(e.label)}</td>${['in_app', 'email', 'sms'].map((ch) => `<td><input type="checkbox" data-ev="${k}" data-ch="${ch}" ${p.prefs[k]?.[ch] ? 'checked' : ''} aria-label="${esc(e.label)} ${ch}"></td>`).join('')}</tr>`).join('')}
      </tbody></table></div>
      <div style="margin-top:10px" class="filters"><button class="btn primary" id="savePrefs">Save preferences</button>
        <label>SMS phone <input type="tel" id="phone" placeholder="${p.hasPhone ? 'on file (hidden)' : '+1 555 0100'}"></label><button class="btn sm" id="savePhone">Save phone</button></div>
      <div class="muted small">Email and SMS messages never include client names or policy details — only a prompt to sign in.</div>
    </div></div>`;
  $('#markAll').addEventListener('click', async () => { const r = await api('POST', '/notifications/read', { all: true }); state.me.unread = r.unread; renderNotifications(); });
  page.addEventListener('click', (e) => { const a = e.target.closest('[data-nid]'); if (a) api('POST', '/notifications/read', { ids: [Number(a.dataset.nid)] }).then((r) => { state.me.unread = r.unread; }); });
  $('#savePrefs').addEventListener('click', async () => {
    const prefs = {};
    page.querySelectorAll('[data-ev]').forEach((c) => { (prefs[c.dataset.ev] ||= {})[c.dataset.ch] = c.checked; });
    await api('PUT', '/notifications/prefs', { prefs }); toast('Preferences saved');
  });
  $('#savePhone').addEventListener('click', async () => { try { await api('PUT', '/me/phone', { phone: $('#phone').value }); toast('Phone saved (encrypted)'); } catch (e) { toast(e.message); } });
}

// ------------------------------------------------------------------ integrations
const TYPE_LABEL = { manual_entry: 'CSR portal check-in', api: 'Official API', data_feed: 'Approved data feed', report_upload: 'Carrier report upload', portal: 'Portal integration', document: 'Document processing' };
const ACCESS = { approved: '<span class="badge b-good">✓ Access approved</span>', pending_approval: '<span class="badge b-warn">◷ Awaiting carrier approval</span>', not_permitted: '<span class="badge b-crit">✕ Not permitted</span>', not_requested: '<span class="badge b-muted">Not requested</span>' };
async function renderIntegrations() {
  const page = shell('integrations', 'Integrations', 'CRM and carrier connections, what each provides, and sync health');
  const d = await api('GET', '/integrations');
  const mbx = d.canManage ? await api('GET', '/integrations/mailbox').catch(() => null) : null;
  const lastCrm = d.crm.lastSync;
  const manual = d.carriers.filter((c) => c.integrationType === 'manual_entry'), connected = d.carriers.filter((c) => c.integrationType !== 'manual_entry');
  page.innerHTML = `
  <div class="card"><h2>${esc(d.crm.name)} <span class="hint">system of record for clients, agents and opportunities</span><span class="right">${d.canSync ? '<button class="btn sm" id="crmSync">Sync CRM now</button>' : ''}</span></h2>
    <div class="kv"><div>Last sync</div><div>${lastCrm ? `${fmtDate(lastCrm.finished_at)} — ${esc(lastCrm.status)} ${lastCrm.stats_json ? '<span class="muted small">· ' + esc(Object.entries(JSON.parse(lastCrm.stats_json)).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${v} ${k.replace(/([A-Z])/g, ' $1').toLowerCase()}`).join(' · ')) + '</span>' : ''}` : 'Never'}</div>
    <div>Write policy</div><div>Only mapped fields (stage, policy number, dates, carrier status) can be written; every write is permission-checked, confirmed by read-back and logged with the old value.</div></div></div>
  ${d.canManage && d.crm.connection ? crmConnectionCard(d.crm.connection) : ''}
  ${mbx ? mailboxCard(mbx) : ''}
  ${manual.length ? `<div class="card"><h2>Carriers <span class="hint">contracted through Family First Life (IMO) · no API or data feed — a CSR checks each carrier's agent portal and records what it shows</span>${can('carrier.enter') ? '<span class="right"><a class="btn sm primary" href="#/checkins">Portal check-ins</a></span>' : ''}</h2>
    ${table([{ key: 'name', label: 'Carrier' }, { key: 'policies', label: 'Policies', num: 1 },
      { key: 'dueForCheck', label: `Due for check (${state.me.portalCheckDays}+ days)`, num: 1, render: (c) => (c.dueForCheck ? `<span class="badge b-warn">! ${c.dueForCheck}</span>` : '<span class="badge b-good">✓ 0</span>') },
      { key: 'lastCheckIn', label: 'Most recent check-in', render: (c) => (c.lastCheckIn ? `${fmtDate(c.lastCheckIn)} <span class="muted small">(${ago(c.lastCheckIn)})</span>` : '<span class="unavail">Never</span>') },
      { key: 'lastSyncMessage', label: 'Last entry', render: (c) => esc(c.lastSyncMessage || '—') },
      { key: 'enabled', label: 'Enabled', render: (c) => (d.canManage ? `<label class="chk"><input type="checkbox" data-enable="${c.id}" ${c.enabled ? 'checked' : ''}>Enabled</label>` : c.enabled ? 'Yes' : 'No') }], manual)}
    <div class="muted small" style="margin-top:8px">No carrier credentials are stored here — staff sign in to each portal with their own login. Every field a CSR enters is shown as “Carrier portal · entered by NAME” with the time, and the CRM is only changed after someone confirms. If Family First Life or a carrier later offers an API or data feed, that carrier switches to automatic sync.</div></div>` : ''}
  ${connected.length ? `<div class="grid3">${connected.map((c) => `<div class="card"><h2>${esc(c.name)}</h2>
      <div style="margin-bottom:8px">${ACCESS[c.accessStatus] || esc(c.accessStatus)} <span class="badge b-info">${esc(TYPE_LABEL[c.integrationType] || c.integrationType)}</span> ${c.webhooks ? '<span class="badge b-muted">Webhooks</span>' : ''}</div>
      <div class="small">${esc(c.accessNotes || '')}</div>
      <div class="kv small" style="margin-top:8px"><div>Policies</div><div>${num(c.policies)}</div><div>${c.integrationType === 'manual_entry' ? 'Last check-in' : 'Last sync'}</div><div>${c.lastSyncAt ? `${ago(c.lastSyncAt)} — ${c.lastSyncStatus === 'success' ? '<span class="badge b-good">✓ OK</span>' : `<span class="badge b-crit">✕ ${esc(c.lastSyncStatus || '')}</span>`}` : 'Never'}</div>
        <div>Result</div><div>${esc(c.lastSyncMessage || '—')}</div><div>Schedule</div><div>${c.integrationType === 'manual_entry' ? `CSR checks open cases every ${state.me.portalCheckDays} days` : c.webhooks ? 'Webhooks + daily safety poll' : c.pollMinutes ? `Every ${c.pollMinutes} min` : 'Manual / upload'}</div>
        <div>Auto-update CRM</div><div>${c.autoUpdateCrm ? 'Yes — only blank or behind fields, never conflicts' : 'No — staff confirm each update'}</div>
        <div>Credential</div><div>${c.credentialRef ? `<code>${esc(c.credentialRef)}</code> (encrypted vault)` : c.integrationType === 'manual_entry' ? 'None stored — staff sign in to the portal themselves' : '—'}</div></div>
      <div class="filters" style="margin-top:10px">
        ${d.canSync && c.supportsPull && c.accessStatus === 'approved' ? `<button class="btn sm" data-sync="${c.id}">Sync now</button>` : ''}
        ${d.canSync && c.supportsUpload ? `<input type="file" data-file="${c.id}" accept=".csv,.txt"><button class="btn sm" data-upload="${c.id}">Upload report</button>` : ''}
        ${c.integrationType === 'manual_entry' && can('carrier.enter') ? '<a class="btn sm" href="#/checkins">Portal check-ins</a>' : ''}
        ${d.canManage ? `<label class="chk"><input type="checkbox" data-enable="${c.id}" ${c.enabled ? 'checked' : ''} ${c.accessStatus !== 'approved' ? 'disabled' : ''}>Enabled</label>` : ''}
      </div></div>`).join('')}</div>` : ''}
  ${connected.length ? `<div class="card"><h2>What each connected carrier provides <span class="hint">fields not provided are shown as “unavailable” — never assumed</span></h2>
    <div class="tbl-wrap"><table class="t matrix"><thead><tr><th>Field</th>${d.matrix.filter((m) => !m.manual).map((m) => `<th>${esc(m.code)}</th>`).join('')}</tr></thead><tbody>
    ${Object.entries(d.fields).map(([k, l]) => `<tr><td>${esc(l)}</td>${d.matrix.filter((m) => !m.manual).map((m) => `<td>${m.manual ? '<span class="yes manual" title="entered by a CSR from the carrier portal">✎</span>' : m.accessStatus !== 'approved' ? '<span class="no" title="no access yet">·</span>' : m.fields[k] ? '<span class="yes" aria-label="provided">✓</span>' : '<span class="no" aria-label="not provided">—</span>'}</td>`).join('')}</tr>`).join('')}
    </tbody></table></div></div>` : ''}
  <div class="${connected.length || d.unmatched ? 'grid2' : ''}">
    ${connected.length || d.unmatched ? `<div class="card"><h2>Unmatched carrier records <span class="hint">carrier data that could not be matched to a CRM record — never auto-created</span></h2><div id="unmatched">${d.unmatched ? '<div class="empty">Loading…</div>' : '<div class="muted">None.</div>'}</div></div>` : ''}
    <div class="card"><h2>Recent sync runs</h2>${table([{ key: 'source', label: 'Source' }, { key: 'trigger', label: 'Trigger' }, { key: 'started_at', label: 'Started', render: (r) => fmtDate(r.started_at) }, { key: 'status', label: 'Result', render: (r) => r.status === 'success' ? '<span class="badge b-good">✓ success</span>' : `<span class="badge b-crit">✕ ${esc(r.status)}</span><div class="small muted">${esc(r.error || '')}</div>` }], d.runs, { max: 12 })}</div>
  </div>
  ${d.secrets ? `<div class="card"><h2>Credential vault <span class="hint">names only — values are encrypted and never displayed</span></h2>${table([{ key: 'name', label: 'Credential' }, { key: 'updated_by', label: 'Set by' }, { key: 'rotated_at', label: 'Last rotated', render: (r) => fmtDate(r.rotated_at || r.created_at) }, { key: 'x', label: '', render: (r) => `<button class="btn sm" data-rotate="${esc(r.name)}">Rotate…</button>` }], d.secrets)}</div>` : ''}`;
  if (d.unmatched && d.canSync) api('GET', '/integrations/unmatched').then((u) => { $('#unmatched').innerHTML = table([{ key: 'carrier', label: 'Carrier' }, { key: 'insured_name', label: 'Insured', render: (r) => esc(r.insured_name || r.insured || '—') }, { key: 'policy_number', label: 'Policy / app #', render: (r) => esc(r.policy_number || r.application_number || '—') }, { key: 'status_raw', label: 'Carrier status' }, { key: 'detected_at', label: 'Detected', render: (r) => fmtDate(r.detected_at) }], u); }).catch(() => {});
  const run = async (fn, okMsg) => { try { const r = await fn(); toast(okMsg(r), 6000); renderIntegrations(); } catch (e) { toast(e.message, 7000); } };
  const statsMsg = (r) => `Done: ${Object.entries(r.stats || {}).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k} ${v}`).join(', ')}`;
  $('#crmSync')?.addEventListener('click', () => run(() => api('POST', '/integrations/crm/sync', {}), statsMsg));
  page.querySelectorAll('[data-sync]').forEach((b) => b.addEventListener('click', () => run(() => api('POST', `/integrations/carriers/${b.dataset.sync}/sync`, { full: true }), statsMsg)));
  page.querySelectorAll('[data-upload]').forEach((b) => b.addEventListener('click', async () => {
    const f = page.querySelector(`[data-file="${b.dataset.upload}"]`).files[0]; if (!f) return toast('Choose the report file first');
    run(async () => api('POST', `/integrations/carriers/${b.dataset.upload}/upload`, await f.arrayBuffer(), { raw: true, headers: { 'Content-Type': 'text/csv', 'X-Filename': f.name } }), statsMsg);
  }));
  page.querySelectorAll('[data-enable]').forEach((c) => c.addEventListener('change', () => run(() => api('PATCH', `/integrations/carriers/${c.dataset.enable}`, { enabled: c.checked }), () => 'Saved')));
  page.querySelectorAll('[data-rotate]').forEach((b) => b.addEventListener('click', () => {
    const v = prompt(`New value for ${b.dataset.rotate} (stored encrypted; never shown again):`); if (!v) return;
    run(() => api('PUT', `/integrations/secrets/${encodeURIComponent(b.dataset.rotate)}`, { value: v }), () => 'Credential rotated');
  }));
  wireCrmConnection(page);
  wireMailbox(page);
}

function mailboxCard(m) {
  const dis = m.editable ? '' : 'disabled';
  const lc = m.lastCheck;
  return `<div class="card" id="mbx"><h2>Carrier email tracking <span class="hint">carrier status emails are read automatically · <a href="#/emails">Carrier Emails</a></span><span class="right">${m.host && m.hasPassword ? `<span class="badge ${m.enabled ? 'b-good' : 'b-muted'}">${m.enabled ? '✓ Checking every ' + m.everyMinutes + ' min' : 'Paused'}</span>` : '<span class="badge b-muted">Not connected</span>'}</span></h2>
    <p class="small" style="margin-top:0">Use a mailbox just for this (for example a new Gmail account). Set up a rule in your work email that forwards carrier emails to it. The app checks it, records clear updates on the policy, and sends anything uncertain or adverse to Carrier Emails for a person to confirm.</p>
    ${m.editable ? '' : '<p class="small"><b>Turned off on the demo.</b> Anyone with the demo link can sign in here, so never connect a real mailbox on the demo. Try it with Paste or Upload on the Carrier Emails page.</p>'}
    <div class="crmform">
      <label>Mail server<input id="mbHost" value="${esc(m.host || 'imap.gmail.com')}" ${dis}></label>
      <label>Port<input id="mbPort" value="${esc(m.port || 993)}" ${dis}></label>
      <label>Mailbox address (sign-in)<input id="mbUser" type="email" value="${esc(m.user)}" placeholder="carrier-updates@…" ${dis} autocomplete="off"></label>
      <label>App password <span class="muted small">${m.hasPassword ? '(saved — leave blank to keep it)' : ''}</span><input id="mbPw" type="password" placeholder="${m.hasPassword ? '•••••••• saved' : 'App password from the email provider'}" ${dis} autocomplete="new-password"></label>
      <label>Folder<input id="mbFolder" value="${esc(m.folder || 'INBOX')}" ${dis}></label>
      <label>Check every (minutes)<input id="mbEvery" value="${esc(m.everyMinutes || 10)}" ${dis}></label>
      <label class="chk"><input type="checkbox" id="mbOn" ${m.enabled || !m.host ? 'checked' : ''} ${dis}>Check automatically</label>
    </div>
    ${lc ? `<div class="kv small" style="margin-top:8px"><div>Last check</div><div><span class="badge ${lc.ok ? 'b-good' : 'b-crit'}">${lc.ok ? '✓' : '✗'}</span> ${esc(lc.message || '')} <span class="muted">· ${fmtDate(lc.at)}</span></div></div>` : ''}
    <div class="filters" style="margin-top:10px">${m.editable ? '<button class="btn primary sm" id="mbSave">Save</button>' : ''}${m.host && m.hasPassword ? '<button class="btn sm" id="mbCheckNow">Check now</button>' : ''}<span id="mbMsg" class="small"></span></div>
    <details style="margin-top:10px"><summary class="small">Carrier sender addresses (how an email is matched to a carrier)</summary>
      <p class="small muted">The email domains each carrier sends from. Starting values are our best guess: check them against a real email from each carrier and correct them here.</p>
      ${table([{ key: 'name', label: 'Carrier' }, { key: 'domains', label: 'Sender domains', render: (c) => `<input data-dom="${esc(c.id)}" value="${esc(c.domains.join(', '))}" style="width:100%">` },
        { key: 'id', label: '', render: (c) => `<button class="btn sm" data-domsave="${esc(c.id)}">Save</button>` }], m.domains)}
    </details>
  </div>`;
}
function wireMailbox(page) {
  const box = page.querySelector('#mbx'); if (!box) return;
  const msg = (t) => { box.querySelector('#mbMsg').textContent = t; };
  box.querySelector('#mbSave')?.addEventListener('click', async () => {
    const v = (id) => box.querySelector(id).value;
    msg('Saving…');
    try { await api('PUT', '/integrations/mailbox', { host: v('#mbHost'), port: v('#mbPort'), user: v('#mbUser'), password: v('#mbPw') || null, folder: v('#mbFolder'), everyMinutes: v('#mbEvery'), enabled: box.querySelector('#mbOn').checked }); toast('Mailbox saved'); renderIntegrations(); }
    catch (e) { msg(e.message); }
  });
  box.querySelector('#mbCheckNow')?.addEventListener('click', async () => { msg('Checking…'); try { const r = await api('POST', '/integrations/mailbox/check'); toast(r.ok ? 'Mailbox checked' : 'Check failed'); renderIntegrations(); } catch (e) { msg(e.message); } });
  box.querySelectorAll('[data-domsave]').forEach((b) => b.addEventListener('click', async () => {
    try { await api('PUT', `/integrations/carriers/${b.dataset.domsave}/email-domains`, { domains: box.querySelector(`[data-dom="${b.dataset.domsave}"]`).value }); toast('Saved'); } catch (e) { toast(e.message); }
  }));
}
const CRM_MODE = {
  sandbox: ['b-info', 'Demo stand-in', 'The demo reads made-up records from a PolicyTek stand-in. Nothing here touches your real PolicyTek.'],
  not_connected: ['b-muted', 'Not connected', 'Enter the API address and key from PolicyTek, then test the connection.'],
  connected_unmapped: ['b-warn', 'Connected — record mapping needed', 'The address and key are saved. Reading and updating PolicyTek records stays off until the record mapping is built from PolicyTek\'s API documentation and checked against your real records.'],
  live: ['b-good', 'Live', 'Records sync from PolicyTek, and confirmed updates are written back with read-back checks.'],
};
function crmConnectionCard(c) {
  const [cls, label, text] = CRM_MODE[c.mode] || ['b-muted', c.mode, ''];
  const t = c.lastTest;
  const testLine = t ? `<div>Last test</div><div><span class="badge ${t.ok ? 'b-good' : 'b-crit'}">${t.ok ? '✓ Passed' : '✗ Failed'}</span> ${esc(t.message)}${t.status ? ` <span class="muted small">(answer ${t.status}${t.ms != null ? `, ${t.ms} ms` : ''})</span>` : ''} <span class="muted small">· ${fmtDate(t.at)}</span></div>` : '';
  const dis = c.editable ? '' : 'disabled';
  return `<div class="card" id="crmConn"><h2>PolicyTek connection <span class="hint">only owners and administrators see this</span><span class="right"><span class="badge ${cls}">${esc(label)}</span></span></h2>
    <p class="small" style="margin-top:0">${esc(text)}</p>
    ${c.editable ? '' : '<p class="small"><b>Turned off on the demo.</b> Anyone with the demo link can sign in here, so never enter your real PolicyTek key on the demo. Connect PolicyTek on your live setup.</p>'}
    <div class="crmform">
      <label>API address <span class="muted small">(from PolicyTek's API documentation, starts with https://)</span><input id="crmUrl" type="url" placeholder="https://…" value="${esc(c.mode === 'sandbox' ? '' : c.baseUrl)}" ${dis} autocomplete="off"></label>
      <label>API key <span class="muted small">${c.hasKey && c.mode !== 'sandbox' ? '(a key is saved — leave blank to keep it)' : ''}</span><input id="crmKey" type="password" placeholder="${c.hasKey && c.mode !== 'sandbox' ? '•••••••• saved' : 'Paste the key here'}" ${dis} autocomplete="new-password" spellcheck="false"></label>
      <details class="small"><summary>How the key is sent (change only if PolicyTek's docs say so)</summary>
        <label>Header name<input id="crmHdr" value="${esc(c.header)}" ${dis}></label>
        <label>Prefix before the key <span class="muted small">(e.g. Bearer; leave empty for none)</span><input id="crmPfx" value="${esc(c.prefix)}" ${dis}></label>
      </details>
    </div>
    <div class="kv small" style="margin-top:8px">${testLine}<div>Key storage</div><div>Encrypted in the credential vault. It is never shown again, never logged and never sent anywhere except PolicyTek.</div></div>
    <div class="filters" style="margin-top:10px">${c.editable ? '<button class="btn primary sm" id="crmSave">Save</button>' : ''}<button class="btn sm" id="crmTest">Test connection</button><span id="crmMsg" class="small"></span></div>
  </div>`;
}
function wireCrmConnection(page) {
  const box = page.querySelector('#crmConn'); if (!box) return;
  const msg = (t) => { box.querySelector('#crmMsg').textContent = t; };
  box.querySelector('#crmSave')?.addEventListener('click', async () => {
    const body = { baseUrl: box.querySelector('#crmUrl').value, apiKey: box.querySelector('#crmKey').value || null, authHeader: box.querySelector('#crmHdr').value, authPrefix: box.querySelector('#crmPfx').value };
    msg('Saving…');
    try { await api('PUT', '/integrations/crm/connection', body); box.querySelector('#crmKey').value = ''; toast('PolicyTek connection saved'); renderIntegrations(); }
    catch (e) { msg(e.message); }
  });
  box.querySelector('#crmTest').addEventListener('click', async () => {
    msg('Testing…');
    try { const r = await api('POST', '/integrations/crm/test'); toast(r.ok ? 'Connection test passed' : 'Connection test failed'); renderIntegrations(); }
    catch (e) { msg(e.message); }
  });
}

// ------------------------------------------------------------------ administration
async function renderAdmin(params) {
  const tab = params.get('tab') || (can('users.manage') ? (state.me.pendingAccessRequests ? 'access' : 'users') : 'audit');
  const page = shell('admin', 'Administration', 'Users, permissions, audit log, sessions and thresholds');
  const tabs = [can('users.manage') && ['access', `Access requests${state.me.pendingAccessRequests ? ` (${state.me.pendingAccessRequests})` : ''}`], can('users.manage') && ['users', 'Users & access'], can('audit.read') && ['audit', 'Audit log'], can('users.manage') && ['sessions', 'Active sessions'], can('settings.manage') && ['settings', 'Thresholds & retention']].filter(Boolean);
  page.innerHTML = `<div class="tabs">${tabs.map(([k, l]) => `<a href="#/admin?tab=${k}" class="${k === tab ? 'on' : ''}">${l}</a>`).join('')}</div><div id="adm"><div class="empty">Loading…</div></div>`;
  const box = $('#adm');
  try {
    if (tab === 'access') {
      const d = await api('GET', '/admin/access-requests');
      const pending = d.requests.filter((r) => r.status === 'pending'), done = d.requests.filter((r) => r.status !== 'pending');
      state.me.pendingAccessRequests = pending.length;
      const roleOpts = (sel) => Object.entries(d.roles).filter(([k]) => k !== 'owner' && (k !== 'admin' || state.me.access.role === 'owner')).map(([k, r]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${esc(r.label)}</option>`).join('');
      const freeAgents = d.agents.filter((a) => !a.has_login).length;
      const agentOpts = (name) => `<option value="">${freeAgents ? '— choose agent record —' : '— none free: add the agent in PolicyTek first —'}</option>${d.agents.map((a) => `<option value="${a.id}" ${a.has_login ? 'disabled' : ''} ${!a.has_login && a.name.toLowerCase() === String(name).toLowerCase() ? 'selected' : ''}>${esc(a.name)}${a.has_login ? ' (has a login)' : ''}</option>`).join('')}`;
      box.innerHTML = `<div class="card"><h2>Waiting for your decision <span class="hint">nothing is granted until you approve — you choose the role, and agents are linked to their own book only</span></h2>
        ${pending.length ? pending.map((r) => `<div class="card" style="box-shadow:none" data-req="${r.id}">
          <div style="display:flex;gap:12px;align-items:flex-start;flex-wrap:wrap"><div style="flex:1;min-width:260px"><b>${esc(r.name)}</b> · ${esc(r.email)} <span class="badge b-info">asked for ${esc(d.roles[r.requested_role]?.label || r.requested_role)}</span>
            <div class="small muted">${fmtDate(r.created_at)} (${ago(r.created_at)})</div>${r.message ? `<blockquote style="margin:8px 0 0">“${esc(r.message)}”</blockquote>` : ''}</div>
          <div class="filters" style="margin:0;align-items:flex-end">
            <label>Role <select class="rq-role">${roleOpts(r.requested_role)}</select></label>
            <label class="rq-agent-wrap">Agent record <select class="rq-agent">${agentOpts(r.name)}</select></label>
            <input type="text" class="rq-note" placeholder="Note (optional)" style="width:180px">
            <button class="btn sm primary rq-ok">Approve</button><button class="btn sm rq-no">Deny</button></div></div>
          <div class="rq-out"></div></div>`).join('') : '<div class="empty">No requests waiting.</div>'}
        <div class="small muted">People ask for access from the sign-in page (“Request access”). Approving creates their account and a one-time link to set a password (valid 72 hours, emailed to them when email is set up). They then enroll an authenticator app. Every decision is in the audit log.</div></div>
        <div class="card"><h2>Decided</h2>${table([{ key: 'name', label: 'Name' }, { key: 'email', label: 'Email' }, { key: 'requested_role', label: 'Asked for', render: (r) => esc(d.roles[r.requested_role]?.label || r.requested_role) },
          { key: 'status', label: 'Decision', render: (r) => r.status === 'approved' ? `<span class="badge b-good">✓ Approved as ${esc(d.roles[r.granted_role]?.label || r.granted_role)}</span>` : '<span class="badge b-muted">✕ Denied</span>' },
          { key: 'decided_by_name', label: 'By', render: (r) => `${esc(r.decided_by_name || '—')}<div class="small muted">${fmtDate(r.decided_at)}</div>` }, { key: 'decision_note', label: 'Note' }], done, { empty: 'None yet.' })}</div>`;
      box.querySelectorAll('[data-req]').forEach((c) => {
        const syncAgent = () => { const r = c.querySelector('.rq-role').value; c.querySelector('.rq-agent-wrap').style.display = ['agent', 'sales_manager'].includes(r) ? '' : 'none'; };
        c.querySelector('.rq-role').addEventListener('change', syncAgent); syncAgent();
        const decide = async (what) => {
          c.querySelectorAll('button').forEach((b) => { b.disabled = true; });
          try {
            const body = { role: c.querySelector('.rq-role').value, agentId: c.querySelector('.rq-agent').value || undefined, note: c.querySelector('.rq-note').value };
            const out = await api('POST', `/admin/access-requests/${c.dataset.req}/${what}`, body);
            state.me.pendingAccessRequests = Math.max(0, (state.me.pendingAccessRequests || 1) - 1);
            c.querySelector('.rq-out').innerHTML = what === 'deny' ? '<div class="alertbox info">Denied. No account was created.</div>'
              : `<div class="alertbox info">✓ Approved. Account created. Send them this one-time link to set their password (expires ${fmtDate(out.expiresAt)}). It was also queued to their email.
                 <div class="invite-link"><input type="text" readonly value="${esc(out.inviteLink)}" aria-label="One-time setup link"><button class="btn sm" data-copy>Copy</button></div></div>`;
            c.querySelector('[data-copy]')?.addEventListener('click', (ev) => { const i = c.querySelector('.invite-link input'); i.select(); navigator.clipboard?.writeText(i.value); ev.target.textContent = 'Copied'; });
            c.querySelector('.filters').remove();
          } catch (err) { toast(err.message, 6000); c.querySelectorAll('button').forEach((b) => { b.disabled = false; }); }
        };
        c.querySelector('.rq-ok').addEventListener('click', () => decide('approve'));
        c.querySelector('.rq-no').addEventListener('click', () => decide('deny'));
      });
    } else if (tab === 'users') {
      const d = await api('GET', '/admin/users');
      const agentName = Object.fromEntries(d.agents.map((a) => [a.id, a.name]));
      box.innerHTML = `<div class="card"><h2>Users <span class="hint">agents see only their own book unless granted more</span></h2>${table([
        { key: 'name', label: 'Name' }, { key: 'email', label: 'Email' },
        { key: 'role', label: 'Role', render: (u) => `<select data-role="${u.id}">${Object.entries(d.roles).map(([k, r]) => `<option value="${k}" ${u.role === k ? 'selected' : ''}>${esc(r.label || k)}</option>`).join('')}</select>` },
        { key: 'agent_id', label: 'Linked agent', render: (u) => esc(agentName[u.agent_id] || '—') },
        { key: 'grants', label: 'Extra access grants', render: (u) => (u.grants.map((g) => `<span class="badge b-info">${esc(g)} <a href="#" data-ungrant="${u.id}" data-g="${esc(g)}">✕</a></span>`).join(' ') || '<span class="muted">none</span>') + ` <button class="btn sm" data-grant="${u.id}">+ Grant</button>` },
        { key: 'mfa_enabled', label: 'MFA', render: (u) => u.mfa_enabled ? '<span class="badge b-good">✓ On</span>' : '<span class="badge b-warn">! Not enrolled</span>' },
        { key: 'last_login_at', label: 'Last sign-in', render: (u) => u.last_login_at ? ago(u.last_login_at) : 'never' },
        { key: 'active', label: 'Status', render: (u) => `${u.active ? '<span class="badge b-good">Active</span>' : '<span class="badge b-muted">Disabled</span>'} ${u.locked_until ? `<button class="btn sm" data-unlock="${u.id}">Unlock</button>` : ''} <button class="btn sm" data-toggle="${u.id}" data-active="${u.active}">${u.active ? 'Disable' : 'Enable'}</button> <button class="btn sm" data-resetmfa="${u.id}">Reset MFA</button>${!u.last_login_at ? ` <button class="btn sm" data-invite="${u.id}">New setup link</button>` : ''}` },
      ], d.users)}<div class="muted small" style="margin-top:8px">Grants: <code>view_agent:AGT-001</code> (see one agent's book), <code>scope:team</code>, <code>scope:agency</code>, <code>perm:crm.write</code>. Changing access signs the user out.</div></div>`;
      const patch = (id, body, msg) => api('PATCH', `/admin/users/${id}`, body).then(() => { toast(msg); renderAdmin(params); }).catch((e) => toast(e.message));
      box.querySelectorAll('[data-role]').forEach((s) => s.addEventListener('change', () => patch(s.dataset.role, { role: s.value }, 'Role updated')));
      box.querySelectorAll('[data-unlock]').forEach((b) => b.addEventListener('click', () => patch(b.dataset.unlock, { unlock: true }, 'Unlocked')));
      box.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', () => patch(b.dataset.toggle, { active: b.dataset.active !== '1' }, 'Updated')));
      box.querySelectorAll('[data-invite]').forEach((b) => b.addEventListener('click', async () => {
        try { const o = await api('POST', `/admin/users/${b.dataset.invite}/invite`, {}); prompt('One-time setup link (older links stop working). It was also queued to their email:', o.inviteLink); }
        catch (e) { toast(e.message); }
      }));
      box.querySelectorAll('[data-resetmfa]').forEach((b) => b.addEventListener('click', () => confirm('Reset MFA? The user must re-enroll at next sign-in.') && patch(b.dataset.resetmfa, { resetMfa: true }, 'MFA reset')));
      box.querySelectorAll('[data-grant]').forEach((b) => b.addEventListener('click', () => {
        const g = prompt('Grant (e.g. view_agent:AGT-002, scope:team, scope:agency, perm:crm.write):'); if (!g) return;
        api('POST', `/admin/users/${b.dataset.grant}/grants`, { grant: g.trim() }).then(() => { toast('Granted'); renderAdmin(params); }).catch((e) => toast(e.message));
      }));
      box.querySelectorAll('[data-ungrant]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); api('POST', `/admin/users/${a.dataset.ungrant}/grants`, { grant: a.dataset.g, remove: true }).then(() => renderAdmin(params)); }));
    } else if (tab === 'audit') {
      const q = new URLSearchParams({ action: params.get('action') || '', actor: params.get('actor') || '', outcome: params.get('outcome') || '' });
      const rows = await api('GET', '/admin/audit?' + q);
      box.innerHTML = `<div class="card"><h2>Audit log <span class="hint">tamper-evident hash chain</span><span class="right"><button class="btn sm" id="verify">Verify chain integrity</button></span></h2>
        <div class="filters"><input type="text" id="fa" placeholder="Action contains…" value="${esc(q.get('action'))}"><input type="text" id="fu" placeholder="Actor contains…" value="${esc(q.get('actor'))}">
          <select id="fo"><option value="">Any outcome</option>${['success', 'denied', 'failure'].map((o) => `<option ${q.get('outcome') === o ? 'selected' : ''}>${o}</option>`).join('')}</select><button class="btn sm" id="fgo">Filter</button><span id="vres"></span></div>
        ${table([{ key: 'ts', label: 'Time', render: (r) => fmtDate(r.ts) }, { key: 'actor', label: 'Actor' }, { key: 'action', label: 'Action' }, { key: 'resource_id', label: 'Resource', render: (r) => esc([r.resource_type, r.resource_id].filter(Boolean).join(' ')) },
          { key: 'outcome', label: 'Outcome', render: (r) => r.outcome === 'success' ? '<span class="badge b-good">✓ success</span>' : `<span class="badge b-crit">✕ ${esc(r.outcome)}</span>` }, { key: 'details', label: 'Details', render: (r) => r.details && r.details !== '{}' && r.details !== 'null' ? `<pre class="json">${esc(r.details)}</pre>` : '' }, { key: 'ip', label: 'IP' }], rows, { max: 300 })}</div>`;
      $('#fgo').addEventListener('click', () => { location.hash = `#/admin?tab=audit&action=${encodeURIComponent($('#fa').value)}&actor=${encodeURIComponent($('#fu').value)}&outcome=${$('#fo').value}`; });
      $('#verify').addEventListener('click', async () => { const v = await api('GET', '/admin/audit/verify'); $('#vres').innerHTML = v.ok ? `<span class="badge b-good">✓ Chain intact — ${num(v.checked)} entries verified</span>` : `<span class="badge b-crit">✕ Chain broken at entry ${esc(v.brokenAt)}</span>`; });
    } else if (tab === 'sessions') {
      const rows = await api('GET', '/admin/sessions');
      box.innerHTML = `<div class="card"><h2>Active sessions <span class="hint">idle timeout ${state.me.sessionIdleMinutes} min; absolute limit applies</span></h2>${table([{ key: 'name', label: 'User', render: (r) => esc(r.name || r.email || r.user_id) }, { key: 'role', label: 'Role' }, { key: 'created_at', label: 'Signed in', render: (r) => fmtDate(r.created_at) }, { key: 'last_seen', label: 'Last activity', render: (r) => ago(r.last_seen) }, { key: 'ip', label: 'IP' }, { key: 'user_agent', label: 'Device' }], rows)}</div>`;
    } else if (tab === 'settings') {
      const s = await api('GET', '/admin/settings');
      const LBL = { portal_check_days: 'Re-check open cases in the carrier portal every (days)', pending_alert_days: 'Alert when pending more than (days)', unpaid_alert_days: 'Alert when issued but unpaid for (days)', stale_record_days: 'Flag records not updated for (days)', crm_sync_minutes: 'CRM sync interval (minutes)', digest_hour_utc: 'Send the daily to-do list at (hour, UTC; 13 = 8 AM Eastern)' };
      box.innerHTML = `<div class="card"><h2>Thresholds & data retention</h2><div class="kv">${Object.entries(s).filter(([k]) => /^\d+$/.test(String(s[k]))).map(([k, v]) => `<div><label for="set_${k}">${esc(LBL[k] || k.replace(/_/g, ' '))}</label></div><div><input type="number" min="1" id="set_${k}" data-set="${k}" value="${esc(v)}"></div>`).join('')}</div>
        <button class="btn primary" id="saveSet" style="margin-top:12px">Save</button><div class="muted small" style="margin-top:8px">Retention values govern automatic purging of old audit entries, sessions, notifications and conversations. Confirm them with your compliance counsel.</div></div>`;
      $('#saveSet').addEventListener('click', async () => { const body = {}; box.querySelectorAll('[data-set]').forEach((i) => { body[i.dataset.set] = i.value; }); try { await api('PUT', '/admin/settings', body); toast('Settings saved'); } catch (e) { toast(e.message); } });
    }
  } catch (e) { box.innerHTML = `<div class="alertbox crit">${esc(e.message)}</div>`; }
}

// ------------------------------------------------------------------ router & boot
function route() {
  if (location.hash.startsWith('#/setup')) return renderSetup(new URLSearchParams(location.hash.split('?')[1] || '').get('token') || '');
  if (!state.me) return;
  const [path, qs] = (location.hash.slice(2) || 'dashboard').split('?');
  const params = new URLSearchParams(qs || '');
  const [view, id] = path.split('/');
  const R = { dashboard: renderDashboard, assistant: renderAssistant, policies: renderPolicies, attention: renderAttention, discrepancies: renderDiscrepancies, checkins: renderCheckins, emails: renderEmails, reports: renderReports, notifications: renderNotifications, integrations: renderIntegrations, admin: renderAdmin };
  if (view === 'policy' && id) return renderPolicy(decodeURIComponent(id), { enter: params.get('enter') === '1' }).catch(fail);
  (R[view] || renderDashboard)(params).catch(fail);
  window.scrollTo(0, 0);
}
function fail(e) { if (e.message !== 'Signed out') { const p = $('#page'); if (p) p.innerHTML = `<div class="alertbox crit">${esc(e.message)}</div>`; } }
function stopPolling() { clearInterval(state.pollTimer); state.pollTimer = null; }
async function boot() {
  if (location.hash.startsWith('#/setup')) return route();
  try {
    const r = await fetch('/api/auth/me', { credentials: 'same-origin' });
    const d = await r.json();
    if (!r.ok) return renderLogin(d.sessionExpired ? 'Your session expired. Please sign in again.' : '');
    state.me = d;
    if (!location.hash) location.hash = '#/dashboard';
    route();
    stopPolling();
    state.pollTimer = setInterval(async () => {
      try {
        const n = await api('GET', '/notifications', undefined, { background: true });
        if (n.unread !== state.me.unread) { state.me.unread = n.unread; const c = document.querySelector('.nav a[href="#/notifications"]'); if (c) c.innerHTML = `<span class="ico">🔔</span>Notifications${n.unread ? `<span class="count">${n.unread}</span>` : ''}`; }
      } catch { /* signed out handled in api() */ }
    }, 60_000);
  } catch { renderLogin('Cannot reach the server.'); }
}
window.addEventListener('hashchange', route);
boot();
