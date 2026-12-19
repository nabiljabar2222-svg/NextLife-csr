# Integrations

## Current state

**CRM: PolicyTek (Enterprise plan).** PolicyTek's API access appears to be limited to its
enterprise tier, and no public API documentation was found, so the build syncs with a local
*PolicyTek stand-in* (`server/sandbox`) through the generic REST adapter. The stand-in's record page
says plainly that it is not PolicyTek. Swapping in the real PolicyTek API means filling in
`server/crm/crm-mapping.json` (object, field and stage names) or adding a `policyTekCrm.js` adapter
with the same five methods. Nothing else changes.

**Connecting it.** On a live install, the owner or an administrator enters PolicyTek's API address
and key under Integrations › PolicyTek connection. The key goes into the encrypted vault, and the
header name and prefix used to send it can be changed to match PolicyTek's docs. **Test connection**
makes one request and reports what PolicyTek answered. The connection then reads "Connected —
record mapping needed": record sync and CRM writes stay off (`crm_mode = connected_unmapped`, see
`server/crm/connection.js`) until the mapping above is built and verified, which sets `crm_mode =
live`. The public demo refuses real credentials. Steps for users: [DEPLOY.md](DEPLOY.md), Part 5.

**Carriers: Aetna, Americo, Fidelity Life (InstaBrain), Corebridge, Ethos, Transamerica, Mutual of Omaha, Aflac.**
All of them are contracted through the agency's IMO, **Family First Life (FFL)**, and none of them is connected by API or data feed today:
staff check each carrier's agent portal. The app is built around that workflow:

| Piece | What it does |
|---|---|
| **Portal Check-ins** page | Lists open cases (pending, approved, issued, issued-not-paid) not checked in `portal_check_days` days (default 3), grouped by carrier so a CSR can work one portal at a time. |
| **Update from carrier portal** form (on each policy) | The CSR copies the portal's own status wording, picks the matching standard status, and fills in whatever else the portal shows: numbers, dates, class, the decision and its verbatim reason, first premium, and the requirements list. |
| Same pipeline as an API feed | The entry is ingested by `ingestPortalEntry()` exactly like a carrier record. The same rules apply (issued + premium not received → Issued Not Paid; pending + open requirement → Additional Requirements Needed), the CRM is compared, and differences go to *CRM vs carrier*. |
| Provenance | Every field entered is labeled “*Carrier* portal · entered by *name*” with the check-in time. Blank fields are left alone, never wiped. Each check-in is in the audit log. |
| Permissions | Owner, Administrator, Sales Manager and CSR can record check-ins (`carrier.enter`). Agents cannot. |

Two faster ways in, both through the same `ingestPortalEntry()` pipeline (`via` = `email` or `report`):

| Piece | What it does |
|---|---|
| **Carrier email tracking** (`server/email/`) | Reads a forwarding mailbox over IMAP (app password in the vault, key `email.imap_password`), or pasted / `.eml` emails. Matches the carrier by sender domain (editable per carrier, `settings_json.emailDomains`) and the policy by number. Clear forward steps are applied and labeled "*Carrier* email — read automatically"; adverse, backward, unclear or unmatched emails go to **Carrier Emails** for a person to confirm. Negations ("has not been approved") are not read as a status. |
| **Carrier report upload** (`server/reports/reportImport.js`) | CSV or .xlsx from a carrier portal. Finds the header row, guesses columns and status words, and previews each row (will update / no change / closes the case / earlier stage / not recognized / no match) before anything is written. Remembers `reportMapping` and `reportStatusMap` per carrier. The file is stored encrypted as a document. |
| **Daily to-do list** (`scheduler.js` `dailyDigest`) | One message a day at `digest_hour_utc`: counts of cases due for a check, emails waiting, clients behind on premium, open requirements. No client details. |

The sender domains and the status wording are starting guesses. They need checking against real
emails and reports from each carrier.

No carrier portal credentials are stored or used by the app. Staff sign in to the portals
themselves. Automating a portal (screen scraping) is not built and should only happen where the
carrier's terms explicitly allow it.

Product names in the sandbox (“Final Expense Whole Life”, “Indexed Universal Life”) are
placeholders, as are every client, case, status and reason.

## What is still needed to go live

1. **PolicyTek**: the API documentation and an API key, from PolicyTek support or your account
   manager. Also needed: how a policy/application is stored (object and field names), your pipeline
   stage names, and which fields the system may write back.
2. **Family First Life (IMO)**: ask FFL whether agents or agencies can get a pending/issued
   case-status export, report or data feed across carriers. If FFL offers one, it would replace manual
   portal check-ins for every carrier at once, and would plug in as a `data_feed` or `report_upload`
   adapter. If FFL only has its own web back office, the CSR check-in workflow stays.
3. **Carriers**: whether any of the eight offer an agency API or a pending-business report for your
   hierarchy, plus your agent writing numbers per carrier (to match records to agents).
4. **Credentials**: entered through Integrations → Credential vault after deployment, never sent in
   chat or committed to code.

## Adding a carrier

1. Create `server/carriers/adapters/<name>.js` extending `CarrierAdapter`. Implement whichever of
   `fetchRecords({ since })`, `parseUpload(buffer, filename)`, `parseWebhook(rawBody, headers)` and
   `healthCheck()` the carrier supports, and list the fields it supplies in `capabilities`.
   Return canonical records (see the comment at the top of `CarrierAdapter.js`). **Leave a field
   `undefined` when the carrier doesn't send it** — never fill it in.
2. Read credentials with `this.ctx.getSecret('carrier.<code>.<name>')`; never hardcode them.
3. Call `this.assertPermitted()` before any network access. It refuses unless the carrier's
   `access_status` is `approved`.
4. Create `server/carriers/status-maps/<CODE>.json` mapping every carrier status string to a standard
   status (and decision type for declines, postponements, withdrawals, rated offers). Add
   requirement codes to `requirementCategories`. Unmapped wording is flagged, not guessed.
5. Register the adapter in `server/carriers/registry.js` and add a row to `carriers` (code, name,
   integration type, adapter, poll interval, webhook support, access status, notes).
6. Map the carrier's agent numbers to agents in `agent_carrier_numbers`.
7. Test against the carrier's sandbox or a sample file first.

A carrier that is only checked by staff uses the `manual_portal` adapter (`manualPortal.js`). The
Summit/Harborview/Pinecrest/Bluewater adapters in the repo are templates for API, OAuth, CSV-feed
and report-upload carriers, and are not in use. Portal automation (screen scraping) is only
acceptable where the carrier's terms explicitly allow it. `portalPlaceholder.js` refuses to run until access is marked approved, and an approved portal adapter
should still prefer any API or report the carrier offers.

## Connecting the CRM

`server/crm/adapters/restCrm.js` is a generic REST adapter driven by `server/crm/crm-mapping.json`
(object name, field names, stage list, which fields are writable). For a CRM with its own SDK or
auth flow, add an adapter with the same five methods (`describe`, `listPolicyRecords`,
`getPolicyRecord`, `updatePolicyRecord`, `recordUrl`) and point `crmService.js` at it. Before enabling write-back, confirm with
the agency which fields may be changed and run the read-back test against a CRM sandbox.

## Webhooks and polling

Carriers that support webhooks post to `/api/webhooks/carriers/<CODE>`; the adapter verifies the
signature (HMAC for the sandbox carrier) before anything is processed. Webhook carriers are still
polled once a day as a safety net. Others are polled on their configured interval. The CRM is synced
every `crm_sync_minutes`.
