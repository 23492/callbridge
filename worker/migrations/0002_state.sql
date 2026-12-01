-- Small key/value state for the status page, e.g. sf_auth_error when the Salesforce refresh token is refused.
CREATE TABLE state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  at TEXT NOT NULL
);
