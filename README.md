# Agency AI CSR — Life Insurance Agency Operations System

An AI customer-service and operations assistant for a life insurance agency. It connects to the agency
CRM and to each contracted carrier, normalizes every application and policy into one set of statuses,
keeps the source and timestamp of every field, flags where the CRM and the carrier disagree, and
answers plain-English questions such as:

- “Show me everything that's going on in my agency”
- “Why didn't John Patterson's application get approved?”
- “Which policies are issued but not paid?” · “Show canceled policies for Agent Mike”
- “Which applications have missing requirements?” · “Which agents have the most pending applications?”

> **This build runs against a sandbox.** Your real setup is PolicyTek (Enterprise) as the CRM, and
> eight carriers through your IMO, Family First Life (FFL): Aetna, Americo, Fidelity Life (InstaBrain), Corebridge, Ethos, Transamerica,
> Mutual of Omaha and Aflac. Today a CSR checks their agent portals. The app ships with fictional
> clients and agents, a local *PolicyTek stand-in*, and a **Portal Check-ins** workflow where a CSR
> records what each portal shows. Connecting the real PolicyTek API (or an IMO status feed) is one
> adapter each — see [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

## Run it

Requires Node.js 22.5 or later (uses the built-in `node:sqlite`).

```bash
npm install
```

```bash
npm start
```

Open http://localhost:3000. On first start the sandbox is generated, the PolicyTek stand-in is synced, and
the CSR's past portal check-ins are loaded (about 200 ms).

Demo sign-ins (password `DemoAgency!2026`; the sign-in page has one-click buttons and, in demo mode
only, shows the authenticator code):

| Account | Role | Sees |
|---|---|---|
| owner@demo-agency.test | Agency Owner | everything |
| admin@demo-agency.test | Administrator | everything, user admin, audit |
| laura@demo-agency.test | Sales Manager | her team (3 agents) |
| csr@demo-agency.test | CSR (Carlos Diaz) | all policies; records portal check-ins; updates the CRM with confirmation |
| mike@demo-agency.test, sarah@… | Agent | own book only |

New people click **Request access** on the sign-in page. The owner or an administrator approves or
denies each request under Administration › Access requests, chooses the role (and links an agent to
their agent record), and the person gets a one-time link to set their password. The demo has two
requests waiting (Tom Becker, agent; Nina Alvarez, CSR).

Each policy shows its **payment status** next to its status: first premium received / not received,
and for policies in force, current, in grace period, past due or lapsed, with the paid-to date.
These come from the carrier or the CSR's portal check-in and are never assumed. Filter by it on
Policies & Apps, see "Premium behind" on the dashboard, or ask the assistant
"Which policies are past due on premium?".

**Putting it online** (the demo, your live setup, and connecting PolicyTek): see
[docs/DEPLOY.md](docs/DEPLOY.md).

Other commands:

```bash
npm test            # 27 unit + end-to-end tests (boots its own throwaway server)
```

```bash
npm run reset-demo  # wipe and regenerate the sandbox data
```

## Turning on the Claude model

Out of the box the assistant uses a built-in deterministic engine over the same data tools, because
client data must not go to an AI provider until that provider is vetted and contracted (see
[docs/SECURITY_COMPLIANCE.md](docs/SECURITY_COMPLIANCE.md)). Once that is done:

```bash
ant auth login   # or set ANTHROPIC_API_KEY
```

```bash
AI_PROVIDER_APPROVED=true npm start
```

The model (`claude-opus-5-5`, adaptive thinking) is given only the user's permission-scoped tools; it
cannot see records its user can't, and it can only *propose* CRM changes, which a person confirms.
Server-side refusal fallbacks are enabled. If the AI service fails, answers fall back to the built-in
engine with a notice.

## Configuration (environment variables)

| Variable | Purpose |
|---|---|
| `APP_MASTER_KEY` | 32-byte base64 key for field/document/credential encryption. **Required in production** (a dev key is generated in `data/` otherwise). Keep it in a secrets manager / KMS. |
| `NODE_ENV=production` | Disables demo mode and sandbox routes, requires the master key and secure cookies |
| `SECURE_COOKIES`, `TLS_CERT_FILE`, `TLS_KEY_FILE` | HTTPS (or terminate TLS at a proxy) |
| `SESSION_IDLE_MINUTES` (15), `SESSION_ABSOLUTE_HOURS` (8), `MAX_FAILED_LOGINS`, `LOCKOUT_MINUTES` | Session and lockout policy |
| `AI_PROVIDER_APPROVED`, `AI_MODEL`, `AI_EFFORT` | AI provider gate and settings |
| `SMTP_URL`, `EMAIL_FROM` | Email alerts (alerts never contain client details) |
| `SMS_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `SMS_FROM` | Optional SMS alerts |
| `DATA_DIR`, `DB_FILE`, `PORT`, `PUBLIC_URL` | Storage and networking |
| `SCHEDULER_ENABLED`, `SCHEDULER_TICK_SECONDS` | Background polling, threshold alerts, retention purge |

Carrier and CRM credentials are **not** environment variables or code: they live in the encrypted
credential vault and are set or rotated from Integrations → Credential vault.

## What's in the app

| Screen | What it does |
|---|---|
| Dashboard | KPIs for today / this week / this month / last month / custom range, filtered by agent and carrier; production by agent and by carrier (chart or table); attention list |
| AI Assistant | Plain-English questions with follow-ups, tables (Client, Agent, Carrier, Policy #, Status, Status date, Outstanding issue, Recommended next action), clickable rows, clarification when a name matches several records, CRM-update proposals with Confirm / Reject |
| Policies & Apps | Search by name, phone, email, policy or application number; filter by status, agent, carrier, requirements, staleness, mismatch |
| Policy record | Standardized status beside the carrier's original wording; official carrier decision, carrier requirements, AI interpretation and suggested next step shown as separate labeled blocks; every field with source and last-updated time; CRM-vs-carrier differences; CRM change history with old values; documents; status history; payments; commissions; “Open in CRM” |
| Needs Attention | Declined, postponed, withdrawn, requirements (APS, medical records, signatures, financials, premium), stalled, unpaid, rated |
| CRM vs Carrier | Review queue of every difference; propose a verified CRM update or resolve with a required note |
| Carrier Emails | Carrier status emails, read from a forwarding mailbox (or pasted / uploaded as .eml). Clear forward steps are recorded automatically; adverse, backward or unclear ones wait for a person to confirm |
| Carrier Reports | Upload a carrier's pending or in-force report (CSV or Excel); preview every change, then update all matching cases at once. Column and status choices are remembered per carrier |
| Notifications | In-app inbox; per-user, per-event choice of in-app / email / SMS |
| Integrations | CRM and carrier status, what each carrier provides, sync/upload, unmatched records, sync history, credential vault |
| Administration | Users, roles and grants, MFA reset, tamper-evident audit log with integrity check, active sessions, thresholds and retention |

More: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) ·
[docs/SECURITY_COMPLIANCE.md](docs/SECURITY_COMPLIANCE.md)
