-- Central data model for the AI CSR / operations system.
-- This is the operational data store that sits between the CRM and the carriers.
-- The CRM stays the system of record for the agency; carriers stay the source of
-- truth for carrier decisions. Every carrier/CRM-sourced value keeps provenance.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agents (
  id            TEXT PRIMARY KEY,           -- internal id, e.g. AGT-001
  name          TEXT NOT NULL,
  npn           TEXT,                       -- National Producer Number
  email         TEXT,
  manager_user_id TEXT,                     -- sales manager responsible for this agent
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Writing numbers differ per carrier; this is how carrier records get matched to agents.
CREATE TABLE IF NOT EXISTS agent_carrier_numbers (
  agent_id      TEXT NOT NULL REFERENCES agents(id),
  carrier_id    TEXT NOT NULL REFERENCES carriers(id),
  writing_number TEXT NOT NULL,
  PRIMARY KEY (carrier_id, writing_number)
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('owner','admin','sales_manager','agent','csr')),
  agent_id      TEXT REFERENCES agents(id),  -- set for producers
  phone_enc     TEXT,
  password_hash TEXT NOT NULL,
  mfa_secret_enc TEXT,
  mfa_enabled   INTEGER NOT NULL DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until  TEXT,
  last_login_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Extra grants on top of the role (e.g. 'scope:agency', 'view_agent:AGT-003').
CREATE TABLE IF NOT EXISTS user_grants (
  user_id   TEXT NOT NULL REFERENCES users(id),
  grant_key TEXT NOT NULL,
  granted_by TEXT,
  granted_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, grant_key)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  mfa_passed  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  last_seen   TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  ip          TEXT,
  user_agent  TEXT,
  revoked     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS carriers (
  id               TEXT PRIMARY KEY,        -- e.g. CAR-SML
  code             TEXT NOT NULL UNIQUE,    -- adapter key
  name             TEXT NOT NULL,
  integration_type TEXT NOT NULL CHECK (integration_type IN ('api','data_feed','portal','manual_entry','report_upload','documents','none')),
  adapter          TEXT NOT NULL,
  enabled          INTEGER NOT NULL DEFAULT 0,
  access_status    TEXT NOT NULL DEFAULT 'not_requested', -- approved | pending_approval | not_permitted | not_requested
  access_notes     TEXT,
  poll_minutes     INTEGER NOT NULL DEFAULT 240,
  supports_webhooks INTEGER NOT NULL DEFAULT 0,
  auto_update_crm  INTEGER NOT NULL DEFAULT 0, -- allow automatic CRM writes for non-conflicting carrier data
  credential_ref   TEXT,                    -- name of a vault secret, never the secret itself
  settings_json    TEXT NOT NULL DEFAULT '{}',
  last_sync_at     TEXT,
  last_sync_status TEXT,
  last_sync_message TEXT
);

CREATE TABLE IF NOT EXISTS clients (
  id          TEXT PRIMARY KEY,
  crm_contact_id TEXT UNIQUE,
  first_name  TEXT NOT NULL,
  last_name   TEXT NOT NULL,
  dob_enc     TEXT,
  email_enc   TEXT,
  email_idx   TEXT,
  phone_enc   TEXT,
  phone_idx   TEXT,
  state       TEXT,
  agent_id    TEXT REFERENCES agents(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_clients_name ON clients(last_name, first_name);
CREATE INDEX IF NOT EXISTS ix_clients_email ON clients(email_idx);
CREATE INDEX IF NOT EXISTS ix_clients_phone ON clients(phone_idx);

CREATE TABLE IF NOT EXISTS policies (
  id                  TEXT PRIMARY KEY,
  crm_record_id       TEXT UNIQUE,          -- id of the matching record in the CRM
  client_id           TEXT NOT NULL REFERENCES clients(id),
  agent_id            TEXT REFERENCES agents(id),
  carrier_id          TEXT NOT NULL REFERENCES carriers(id),
  product_name        TEXT,
  policy_number       TEXT,
  application_number  TEXT,
  face_amount         REAL,
  annual_premium      REAL,
  app_submitted_date  TEXT,
  issue_date          TEXT,
  effective_date      TEXT,
  delivery_date       TEXT,
  first_premium_status TEXT,                -- received | not_received | unknown (null = not provided)
  first_premium_date  TEXT,
  premium_status      TEXT,                 -- ongoing premium: current | grace_period | past_due | lapsed (null = not reported)
  paid_to_date        TEXT,                 -- date premiums are paid through, as the carrier reports it
  std_status          TEXT NOT NULL,        -- standardized internal status
  std_status_date     TEXT,
  status_basis        TEXT,                 -- 'carrier' | 'crm' : which source the current status came from
  carrier_status_raw  TEXT,                 -- carrier's original wording, always kept
  crm_status_raw      TEXT,                 -- CRM's original wording, always kept
  underwriting_status TEXT,
  underwriting_class  TEXT,                 -- e.g. Preferred Plus, Standard, Table 4
  decision_type       TEXT,                 -- declined | postponed | rated | approved_as_applied | withdrawn | not_taken | canceled
  decision_reason     TEXT,                 -- verbatim carrier explanation (never AI-generated)
  decision_reason_source TEXT,
  cancellation_reason TEXT,
  withdrawal_reason   TEXT,
  action_required     TEXT,                 -- verbatim carrier "action required" text
  last_carrier_update TEXT,                 -- carrier's own last-updated timestamp
  last_carrier_sync   TEXT,                 -- when we last pulled this policy
  last_crm_update     TEXT,
  field_sources       TEXT NOT NULL DEFAULT '{}', -- JSON: field -> {source, asOf, state}
  crm_snapshot        TEXT NOT NULL DEFAULT '{}', -- last values read from the CRM (canonical names)
  carrier_snapshot    TEXT NOT NULL DEFAULT '{}', -- last values read from the carrier (canonical names)
  needs_review        INTEGER NOT NULL DEFAULT 0,
  review_reason       TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_pol_agent ON policies(agent_id);
CREATE INDEX IF NOT EXISTS ix_pol_carrier ON policies(carrier_id);
CREATE INDEX IF NOT EXISTS ix_pol_status ON policies(std_status);
CREATE INDEX IF NOT EXISTS ix_pol_number ON policies(policy_number);
CREATE INDEX IF NOT EXISTS ix_pol_app ON policies(application_number);

CREATE TABLE IF NOT EXISTS status_history (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id    TEXT NOT NULL REFERENCES policies(id),
  std_status   TEXT NOT NULL,
  raw_status   TEXT,
  source       TEXT NOT NULL,
  status_date  TEXT,
  recorded_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_hist_policy ON status_history(policy_id);

CREATE TABLE IF NOT EXISTS requirements (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id     TEXT NOT NULL REFERENCES policies(id),
  carrier_code  TEXT,                       -- carrier's own requirement code
  description   TEXT NOT NULL,              -- verbatim from carrier
  category_source TEXT,                     -- carrier_code | auto_classified
  category      TEXT NOT NULL,              -- aps | medical_records | exam | labs | financial | signature | initial_premium | amendment | phone_interview | other
  status        TEXT NOT NULL,              -- outstanding | received | waived | in_review | no_longer_listed
  responsible   TEXT,                       -- agent | client | physician | carrier | unknown
  ordered_date  TEXT,
  received_date TEXT,
  source        TEXT NOT NULL,
  as_of         TEXT NOT NULL,
  UNIQUE (policy_id, carrier_code, description)
);

CREATE TABLE IF NOT EXISTS payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id   TEXT NOT NULL REFERENCES policies(id),
  kind        TEXT NOT NULL,                -- initial | renewal
  amount      REAL,
  status      TEXT NOT NULL,                -- received | not_received | returned
  paid_date   TEXT,
  source      TEXT NOT NULL,
  as_of       TEXT NOT NULL,
  UNIQUE (policy_id, kind, paid_date)
);

CREATE TABLE IF NOT EXISTS commissions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id   TEXT REFERENCES policies(id),
  agent_id    TEXT REFERENCES agents(id),
  amount      REAL NOT NULL,
  kind        TEXT,                         -- advance | as_earned | chargeback
  statement_date TEXT,
  source      TEXT NOT NULL,
  as_of       TEXT NOT NULL
);

-- Carrier text kept verbatim, typed so the UI can label it correctly.
CREATE TABLE IF NOT EXISTS carrier_notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id   TEXT NOT NULL REFERENCES policies(id),
  note_type   TEXT NOT NULL,                -- official_decision | requirement_note | correspondence | status_note
  text        TEXT NOT NULL,
  source      TEXT NOT NULL,
  as_of       TEXT NOT NULL,
  UNIQUE (policy_id, note_type, text)
);

CREATE TABLE IF NOT EXISTS discrepancies (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id   TEXT NOT NULL REFERENCES policies(id),
  field       TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'conflict', -- conflict | crm_missing | crm_behind
  crm_value   TEXT,
  carrier_value TEXT,
  carrier_source TEXT,
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  status      TEXT NOT NULL DEFAULT 'open',  -- open | resolved_crm_updated | resolved_crm_correct | dismissed
  resolved_by TEXT,
  resolved_at TEXT,
  resolution_note TEXT
);
CREATE INDEX IF NOT EXISTS ix_disc_open ON discrepancies(status, policy_id);

-- Carrier records we could not match to a CRM policy with certainty. Never auto-linked.
CREATE TABLE IF NOT EXISTS unmatched_carrier_records (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  carrier_id  TEXT NOT NULL,
  policy_number TEXT,
  application_number TEXT,
  insured_name TEXT,
  payload_json TEXT NOT NULL,
  reason      TEXT NOT NULL,
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  status      TEXT NOT NULL DEFAULT 'open',
  UNIQUE (carrier_id, policy_number, application_number)
);

-- History of every value we changed in the CRM (old value kept forever).
CREATE TABLE IF NOT EXISTS crm_change_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id     TEXT REFERENCES policies(id),
  crm_record_id TEXT NOT NULL,
  field         TEXT NOT NULL,
  old_value     TEXT,
  new_value     TEXT,
  source        TEXT NOT NULL,              -- e.g. carrier:SML api 2026-12-18T...
  actor_user_id TEXT,                       -- null = automated sync (authorized by carrier setting)
  reason        TEXT,
  confirmed     INTEGER NOT NULL DEFAULT 0, -- 1 only after read-back verification
  verify_detail TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Write actions proposed by the AI wait here until a human confirms them.
CREATE TABLE IF NOT EXISTS pending_actions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,                -- crm_update
  policy_id   TEXT,
  payload_json TEXT NOT NULL,
  summary     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | executed | rejected | failed | expired
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at  TEXT,
  result_json TEXT
);

-- Tamper-evident audit trail (each row hashes the previous row).
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  user_id     TEXT,
  actor       TEXT NOT NULL,                -- user email or 'system:<component>'
  action      TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  outcome     TEXT NOT NULL,                -- success | denied | failure
  details     TEXT,
  ip          TEXT,
  prev_hash   TEXT,
  hash        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_audit_ts ON audit_log(ts);
CREATE INDEX IF NOT EXISTS ix_audit_user ON audit_log(user_id);

CREATE TABLE IF NOT EXISTS notifications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id),
  event_type  TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT,
  policy_id   TEXT,
  dedupe_key  TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  read_at     TEXT,
  UNIQUE (user_id, dedupe_key)
);

CREATE TABLE IF NOT EXISTS notification_prefs (
  user_id     TEXT NOT NULL REFERENCES users(id),
  event_type  TEXT NOT NULL,
  in_app      INTEGER NOT NULL DEFAULT 1,
  email       INTEGER NOT NULL DEFAULT 0,
  sms         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, event_type)
);

CREATE TABLE IF NOT EXISTS outbox (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  channel     TEXT NOT NULL,                -- email | sms
  to_addr     TEXT NOT NULL,
  subject     TEXT,
  body        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued', -- queued | sent | failed | not_configured
  error       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at     TEXT
);

CREATE TABLE IF NOT EXISTS conversations (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  engine      TEXT NOT NULL,
  messages_json TEXT NOT NULL DEFAULT '[]',   -- model conversation (AI engine)
  context_json TEXT NOT NULL DEFAULT '{}',    -- follow-up context (rules engine)
  transcript_json TEXT NOT NULL DEFAULT '[]', -- what the user saw
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT NOT NULL,                -- crm | carrier:<code>
  trigger     TEXT NOT NULL,                -- schedule | manual | webhook | upload
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT NOT NULL DEFAULT 'running',
  stats_json  TEXT,
  error       TEXT
);

CREATE TABLE IF NOT EXISTS documents (
  id          TEXT PRIMARY KEY,
  policy_id   TEXT REFERENCES policies(id),
  carrier_id  TEXT,
  filename    TEXT NOT NULL,
  mime        TEXT,
  size        INTEGER,
  sha256      TEXT NOT NULL,
  storage_path TEXT NOT NULL,              -- encrypted blob on disk
  extracted_json TEXT,                     -- automated extraction, always flagged for human review
  uploaded_by TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Encrypted credential vault for carrier/CRM API keys.
CREATE TABLE IF NOT EXISTS secrets (
  name        TEXT PRIMARY KEY,
  ciphertext  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  rotated_at  TEXT,
  updated_by  TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- People who ask for an account. Nothing is granted until an owner/administrator approves.
CREATE TABLE IF NOT EXISTS access_requests (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,
  email          TEXT NOT NULL,
  requested_role TEXT NOT NULL CHECK (requested_role IN ('admin','sales_manager','agent','csr')),
  message        TEXT,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied')),
  ip             TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  decided_by     TEXT,
  decided_at     TEXT,
  decision_note  TEXT,
  granted_role   TEXT,
  user_id        TEXT
);
CREATE INDEX IF NOT EXISTS ix_access_req_status ON access_requests(status);

-- One-time links for a new user to set their password. Only the token hash is stored.
CREATE TABLE IF NOT EXISTS user_invites (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  created_by  TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);

-- Carrier status emails (forwarded to the tracking mailbox, or pasted/uploaded by staff).
-- The email text is stored encrypted. Each email is applied automatically only when the
-- carrier, the policy and one clear status are all certain; otherwise it waits for review.
CREATE TABLE IF NOT EXISTS carrier_emails (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  message_key  TEXT NOT NULL UNIQUE,            -- Message-ID, or a hash of the content
  received_at  TEXT NOT NULL,
  intake       TEXT NOT NULL,                   -- mailbox | upload | paste | sample
  from_enc     TEXT,
  subject_enc  TEXT,
  body_enc     TEXT NOT NULL,
  carrier_id   TEXT REFERENCES carriers(id),
  policy_id    TEXT REFERENCES policies(id),
  detected_json TEXT NOT NULL,                  -- what the reader found, with the carrier's own words
  outcome      TEXT NOT NULL CHECK (outcome IN ('applied','needs_review','confirmed','dismissed','no_update')),
  review_reason TEXT,
  decided_by   TEXT REFERENCES users(id),
  decided_at   TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_carrier_emails_outcome ON carrier_emails(outcome, received_at);
CREATE INDEX IF NOT EXISTS idx_carrier_emails_policy ON carrier_emails(policy_id);
