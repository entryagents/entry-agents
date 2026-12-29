-- Operator only. Run periodically on the separate ingress database.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';
WITH expired AS (
  SELECT scope_digest FROM entry_ingress.request_limits
  WHERE expires_at < now()
  ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED
)
DELETE FROM entry_ingress.request_limits USING expired
WHERE request_limits.scope_digest = expired.scope_digest;
COMMIT;
