-- One row per CallBridge session (client_ref). The primary key makes every upload idempotent.
CREATE TABLE calls (
  client_ref TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL,
  failed_step TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  phone TEXT,
  direction TEXT NOT NULL,
  started_at TEXT NOT NULL,
  sf_id TEXT,
  sf_type TEXT,
  contact TEXT,
  via TEXT,
  sha256 TEXT,
  target TEXT,
  duplicate_of TEXT,
  file_name TEXT,
  mime TEXT,
  size INTEGER,
  audio_key TEXT,
  aai_id TEXT,
  transcript TEXT,
  summary TEXT,
  actions TEXT,
  follow_up_date TEXT,
  write TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX calls_hash ON calls (sha256, target);
CREATE INDEX calls_status ON calls (status);

-- Every Salesforce write the Worker made or, in dry-run, would have made.
CREATE TABLE sf_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  client_ref TEXT NOT NULL,
  at TEXT NOT NULL,
  op TEXT NOT NULL,
  sobject TEXT NOT NULL,
  record_id TEXT,
  payload TEXT NOT NULL,
  dry_run INTEGER NOT NULL
);
CREATE INDEX sf_log_ref ON sf_log (client_ref);

-- Test routes: metadata only, never audio (contract "Testroutes").
CREATE TABLE test_calls (
  client_ref TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  scenario TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  duplicate_of TEXT,
  restart_at INTEGER,
  restart_step TEXT
);

-- Pairing: the sha256 of a one-time code and of each client token. Never the code or token itself.
CREATE TABLE pair_codes (
  code_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE clients (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
