# Security and compliance

This describes what the system does and what the agency still has to decide. It is not legal advice;
review it with your compliance counsel before handling production client data.

## Controls built in

| Area | Implementation |
|---|---|
| Encryption in transit | HTTPS (built-in TLS or a terminating proxy), HSTS when secure cookies are on |
| Encryption at rest | AES-256-GCM for client email, phone, date of birth, uploaded documents and stored credentials, with keys derived (HKDF) from `APP_MASTER_KEY`; email/phone searchable only through keyed HMAC blind indexes |
| Authentication | scrypt password hashes, password policy, lockout after repeated failures, per-IP login rate limit |
| MFA | TOTP (RFC 6238) required for every account; enrollment on first sign-in; admin reset |
| Sessions | Server-side, random tokens stored hashed; httpOnly, SameSite=Strict cookie; 15-minute idle and 8-hour absolute expiry; background polling does not extend a session; sessions revoked when role, grants or status change |
| Request safety | CSRF header check on all state-changing calls, strict Content-Security-Policy, no inline scripts, frame denial |
| Access control | Roles (Agency Owner, Administrator, Sales Manager, Agent, CSR) with scopes agency / team / own book; explicit grants (`view_agent:…`, `scope:…`, `perm:…`). Scope is enforced in the SQL of every query, including every tool the AI uses — the AI can never see more than its user |
| Access requests | Anyone can ask for an account from the sign-in page (rate-limited; the answer never reveals whether an email already exists). Nothing is granted until an owner or administrator approves it, choosing the role and, for agents, the one agent record they may see; only the owner can grant Administrator; owner access cannot be requested. Approval creates the account with an unusable password and a one-time set-password link (72 hours; only its hash is stored); the user then must enroll MFA. Requests, approvals, denials and password setup are audited |
| Carrier portal check-ins | Only Owner, Administrator, Sales Manager and CSR may record what a carrier portal shows (agents cannot). Each entry is validated, labeled with the person and time, audited (`carrier.portal_entry`), and never overwrites a field the person left blank. No carrier portal passwords are stored or used by the app |
| Agent privacy | Agents see only their own clients unless granted; notifications are recipient-scoped; email/SMS alerts contain no client details |
| Write safety | Every CRM write is permission-checked, confirmed by read-back and logged with the old value; AI-initiated writes require a person to confirm; no overwrite without history |
| Audit | Hash-chained audit log of sign-ins, record and contact views, searches, AI questions, CRM writes, permission denials, settings and credential changes, with an integrity check in Administration |
| Credentials | Encrypted vault; never in code, config files or logs; rotation from the UI |
| Retention | Configurable purge of sessions, notifications, conversations and audit entries (Administration → Thresholds & retention) |
| Documents | Type and size limits, encrypted storage, access checked and logged per download, automated extraction always flagged for human review |

## Regulations to evaluate

- **Gramm-Leach-Bliley Act (GLBA)** — Privacy Rule and the FTC Safeguards Rule apply to
  insurance agencies' nonpublic personal information: a written information security program, a
  qualified individual responsible for it, risk assessment, access controls, encryption, MFA,
  vendor oversight, and incident response. The controls above support, but do not replace, that
  program.
- **State insurance data security laws** — many states have adopted the NAIC Insurance Data
  Security Model Law (#668), which adds risk assessment, third-party service provider oversight and
  regulator notification of cybersecurity events (often within 72 hours). New York agencies are
  also subject to **NYDFS 23 NYCRR 500**.
- **State insurance privacy laws** (NAIC Model #670/#672 and state equivalents) — notice and
  opt-out obligations for sharing client information.
- **HIPAA** — life insurers and agents are generally not HIPAA covered entities, but medical
  information obtained under a HIPAA authorization (APS, medical records, lab results) carries use
  restrictions, and some carrier agreements impose HIPAA-like terms. Treat underwriting medical
  details as highly sensitive: the system stores carrier requirement descriptions and decline
  wording, not medical records, unless documents are uploaded.
- **Carrier agreements** — agency contracts usually restrict how carrier systems may be accessed
  and how their data may be used. Integrations only run once the carrier's approval is recorded.

## AI provider and vendors

- The system sends **no** client data to an AI provider until `AI_PROVIDER_APPROVED=true` is set.
  Before setting it, confirm the provider is vetted and contractually authorized to process the
  data: data processing terms, commercial terms that exclude training on your data, retention
  terms, and a BAA if you decide medical information requires one (check the provider's current
  eligibility for any zero-retention or HIPAA program you need).
- Production client data is never used for model training by this system: nothing is exported for
  training, and the AI receives only what a single question requires, scoped to the asking user.
- The same vetting applies to email and SMS providers (alerts are designed to carry no client
  details), hosting, and backup providers.

## Before going live

1. Set `NODE_ENV=production`, `APP_MASTER_KEY` (from a secrets manager/KMS), HTTPS and secure cookies.
2. Replace the demo accounts; enroll every user in MFA.
3. Decide retention periods with counsel and set them in Administration.
4. Document the incident response plan and who is notified.
5. Run a penetration test and review the audit log monthly.
6. Back up the database and document store, encrypted, and test restores.
