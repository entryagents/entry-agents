-- Apply manually to the dedicated local entry_turnstile_replay database
-- using an administrator other than the restricted app role. No customer DB.
CREATE SCHEMA entry_ingress;
CREATE TABLE entry_ingress.turnstile_token_replays (
  token_digest text PRIMARY KEY CHECK (token_digest ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL
);
CREATE INDEX turnstile_replays_expiry_idx
  ON entry_ingress.turnstile_token_replays (expires_at);
REVOKE ALL ON SCHEMA entry_ingress FROM PUBLIC;
REVOKE ALL ON TABLE entry_ingress.turnstile_token_replays FROM PUBLIC;
GRANT USAGE ON SCHEMA entry_ingress TO entry_turnstile_replay;
GRANT INSERT, SELECT ON entry_ingress.turnstile_token_replays TO entry_turnstile_replay;

-- Separate pseudonymous user/session issuance counters. Only the dedicated
-- application role can insert/read/update counters, never delete them.
CREATE TABLE entry_ingress.turnstile_issuance_limits (
  scope_digest text PRIMARY KEY CHECK (scope_digest ~ '^[a-f0-9]{64}$'),
  window_start timestamptz NOT NULL,
  issuance_count integer NOT NULL CHECK (issuance_count BETWEEN 1 AND 120),
  expires_at timestamptz NOT NULL
);
CREATE INDEX turnstile_issuance_expiry_idx
  ON entry_ingress.turnstile_issuance_limits (expires_at);
REVOKE ALL ON TABLE entry_ingress.turnstile_issuance_limits FROM PUBLIC;
GRANT SELECT, INSERT ON entry_ingress.turnstile_issuance_limits TO entry_turnstile_replay;
GRANT UPDATE (window_start, issuance_count, expires_at)
  ON entry_ingress.turnstile_issuance_limits TO entry_turnstile_replay;
