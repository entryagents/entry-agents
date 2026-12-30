-- Disposable PostgreSQL proof only; not a live migration.
CREATE TABLE staged_boxd_meter_intents (
  operation_id text PRIMARY KEY,
  owner text NOT NULL,
  marker_digest text NOT NULL,
  machine_digest text NOT NULL,
  aliases jsonb NOT NULL,
  dispatched_at timestamp NOT NULL,
  status text NOT NULL CHECK (status = 'meter_unconfirmed')
);
