-- Local additive compatibility proof, intentionally not in live migrations.
-- Preserve prior unresolved intent rows; raw provider identifiers are not
-- inferable from their digests, so legacy rows remain unconfirmed.
ALTER TABLE staged_boxd_meter_intents
  ADD COLUMN machine_id text,
  ADD COLUMN marker text,
  ADD COLUMN deletion_verified_at timestamp;
ALTER TABLE staged_boxd_meter_intents
  DROP CONSTRAINT staged_boxd_meter_intents_status_check,
  ADD CONSTRAINT staged_boxd_meter_intents_status_check CHECK (
    (status = 'meter_unconfirmed' AND deletion_verified_at IS NULL) OR
    (status = 'deletion_confirmed_meter_unconfirmed'
      AND deletion_verified_at IS NOT NULL
      AND machine_id IS NOT NULL AND marker IS NOT NULL)
  ),
  ADD CONSTRAINT staged_boxd_meter_intent_lookup_pair CHECK (
    (machine_id IS NULL) = (marker IS NULL)
  );
