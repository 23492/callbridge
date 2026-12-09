-- Work for the Orca bot (since 2026-12-09 the summary no longer comes from Gemini but from an Orca chat), after the jobs
-- table of the consultancy-tool. Status: open (notified) -> bezig (fetched by the bot) -> klaar | mislukt.
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  client_ref TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  model_hint TEXT,
  refusals INTEGER NOT NULL DEFAULT 0,
  last_refusal TEXT,
  answer TEXT,
  error TEXT,
  notify_status TEXT,
  notified_at TEXT,
  claimed_at TEXT,
  done_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX jobs_status ON jobs (status, created_at);
CREATE INDEX jobs_call ON jobs (client_ref);

-- The summary job a call in step summarizing waits for. A retry after a failed job makes a new one.
ALTER TABLE calls ADD COLUMN summary_job_id TEXT;
