# Architecture

One Node.js service (Express 5, built-in SQLite) with a plain-JavaScript web front end. It is split
into the ten modules the specification asks for; each lives in its own folder and talks to the others
through small, explicit functions.

```
                ┌──────────────┐     ┌───────────────────────┐
 Browser ──────▶│ Web UI       │────▶│ API (routes/api.js)   │── auth/session, CSRF, RBAC, audit on every call
 (public/)      └──────────────┘     └──────────┬────────────┘
                                                │
   ┌──────────────┬──────────────┬──────────────┼───────────────┬───────────────┬──────────────┐
   ▼              ▼              ▼              ▼               ▼               ▼              ▼
 AI assistant   Reporting     Normalization   Carrier sync    CRM service    Notifications   Documents
 (ai/)          (reporting/)  (normalization/)(sync/)         (crm/)         (notifications/)(documents.js)
   │  tools are the same permission-scoped queries the UI uses
   ▼
 Carrier adapters (carriers/adapters/*)  ── one per carrier: API, data feed, report upload, portal (gated)
 CRM adapter (crm/adapters/restCrm.js)   ── mapping in crm/crm-mapping.json
```

| # | Spec module | Code |
|---|---|---|
| 1 | CRM integration | `server/crm/` — adapter, field mapping, sync, verified write-back with change log |
| 2 | Carrier integration | `server/carriers/` — adapter contract, registry, one adapter per carrier |
| 3 | Data normalization | `server/normalization/` + `server/carriers/status-maps/*.json` |
| 4 | AI assistant | `server/ai/` — tools, Claude tool-use loop, deterministic engine, pending actions |
| 5 | Underwriting & decline analysis | `server/reporting/nextActions.js`, `queries.js` (four labeled statement kinds) |
| 6 | Notifications & monitoring | `server/notifications/`, `server/scheduler.js`, webhooks in `routes/api.js` |
| 7 | Reporting & dashboard | `server/reporting/queries.js`, `public/app.js` |
| 8 | Security & permissions | `server/security/`, `server/auth/`, `server/audit/` |
| 9 | Audit & activity log | `server/audit/audit.js` (hash chain), `crm_change_log`, `sync_runs` |
| 10 | Admin settings | `routes/api.js` admin endpoints, `settings` table, Administration screen |

## Data flow

1. **CRM sync** (`crm/crmService.js`): reads opportunities, contacts and agents through the CRM
   adapter. Client email, phone and date of birth are encrypted on arrival; email and phone get keyed
   blind indexes so they stay searchable. The CRM's view of each policy is kept as `crm_snapshot`.
2. **Carrier sync** (`sync/carrierSync.js`): each adapter returns *canonical records*. A record is
   matched to a CRM policy by policy number, then application number. Unmatched records go to a review
   queue — they are never auto-created as policies. **Portal check-ins** (`ingestPortalEntry`) take
   the same path: a CSR's entry for one policy becomes a canonical record from the `manual_portal`
   adapter, sourced “*Carrier* portal — entered by *name*”. Only the fields the CSR filled in are
   applied, and the CSR's chosen standard status passes through the same rules below.
3. **Normalization**: the carrier's raw status is looked up in that carrier's status map. Unknown
   wording becomes `UNMAPPED` and is flagged for review. Rules: pending + open requirements →
   Additional Requirements Needed; Issued + first premium not received → Issued Not Paid; only the
   carrier's own “in force” wording yields Paid / In Force. The carrier's original wording is stored.
4. **Provenance**: every field gets `{source, asOf, state}` where state is `reported`,
   `reported_empty` (carrier says there is none), `not_provided` (this carrier doesn't supply it) or
   `empty_in_crm`. The UI and the assistant use this to say “unavailable” instead of guessing.
5. **Reconciliation** (`sync/reconcile.js`): compares CRM and carrier for status, policy number, issue
   and effective dates. Each difference is a `conflict`, `crm_behind` or `crm_missing`.
6. **CRM write-back** (`crmService.updateCrmFields`): permission check → write → **read the record
   back** → log every field with its old value, new value, source, actor and whether the read-back
   confirmed it. Only mapped fields can be written. The assistant can only create a *pending action*;
   a person confirms it (30-minute expiry, single use). Automatic updates are off by default and,
   when enabled for a carrier, only fill blank or behind fields — never conflicts.

## The assistant

`ai/orchestrator.js` runs a manual tool-use loop with the Claude API (`claude-opus-5-5`, adaptive
thinking, prompt caching, server-side refusal fallbacks). A manual loop was chosen over a hosted agent
service because every tool call must run in-process under the signed-in user's permissions, CRM
writes need a human confirmation step, and every call is logged; client data also stays in your
infrastructure apart from the model call itself.

Tools (`ai/tools.js`) are thin wrappers over the same scoped queries the UI uses, so the model can
never see more than its user. The system prompt requires: cite source and as-of date, separate the
carrier's official decision from requirements, interpretation and suggestions, never invent reasons,
ask when several records match, and never claim a CRM update that wasn't confirmed.

Until `AI_PROVIDER_APPROVED=true`, `ai/rulesEngine.js` answers with the same tools and composes text
only from their results.

## Storage

SQLite (`node:sqlite`) in `data/`. For a multi-user production deployment, move to PostgreSQL with
encrypted storage; the SQL is plain and the data layer is one file (`server/db/index.js`).
