-- Operator/maintenance role ONLY on the dedicated local replay database.
-- Run periodically (e.g. hourly); repeat bounded batches if necessary.
-- Never grant DELETE to the application role. Never delete unexpired claims.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';
WITH expired AS (
  SELECT token_digest FROM entry_ingress.turnstile_token_replays
  WHERE expires_at < now()
  ORDER BY expires_at
  LIMIT 1000
  FOR UPDATE SKIP LOCKED
)
DELETE FROM entry_ingress.turnstile_token_replays
USING expired
WHERE turnstile_token_replays.token_digest = expired.token_digest;
WITH expired AS (
  SELECT scope_digest FROM entry_ingress.turnstile_issuance_limits
  WHERE expires_at < now()
  ORDER BY expires_at
  LIMIT 1000
  FOR UPDATE SKIP LOCKED
)
DELETE FROM entry_ingress.turnstile_issuance_limits
USING expired
WHERE turnstile_issuance_limits.scope_digest = expired.scope_digest;
COMMIT;
