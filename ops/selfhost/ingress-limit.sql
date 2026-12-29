-- Operator only. Apply to the separate local entry_ingress database,
-- as an administrator other than the restricted application login.
BEGIN;
CREATE SCHEMA entry_ingress;
CREATE TABLE entry_ingress.request_limits (
  scope_digest text PRIMARY KEY CHECK (scope_digest ~ '^[a-f0-9]{64}$'),
  window_start timestamptz NOT NULL,
  request_count integer NOT NULL CHECK (request_count BETWEEN 1 AND 120),
  expires_at timestamptz NOT NULL CHECK (expires_at > window_start)
);
CREATE INDEX request_limits_expiry_idx ON entry_ingress.request_limits(expires_at);
REVOKE ALL ON SCHEMA entry_ingress FROM PUBLIC;
REVOKE ALL ON TABLE entry_ingress.request_limits FROM PUBLIC;
GRANT USAGE ON SCHEMA entry_ingress TO entry_ingress;
GRANT SELECT, INSERT ON entry_ingress.request_limits TO entry_ingress;
GRANT UPDATE (window_start, request_count, expires_at) ON entry_ingress.request_limits TO entry_ingress;
COMMIT;
