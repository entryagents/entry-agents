-- Keep the index/shape transition atomic even under legacy reconciliation,
-- which executes each statement-breakpoint independently. No unguarded writer
-- can observe the kind constraints or uniqueness between replacement steps.
DO $continuity_migration$
BEGIN
  LOCK TABLE "chat_continuity_events" IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE "chat_continuity_events" DROP CONSTRAINT IF EXISTS "chat_continuity_event_v1_kind";
  ALTER TABLE "chat_continuity_events" DROP CONSTRAINT IF EXISTS "chat_continuity_event_queue_count";
  ALTER TABLE "chat_continuity_events" ALTER COLUMN "queue_after_count" DROP NOT NULL;
  ALTER TABLE "chat_continuity_events" ADD COLUMN IF NOT EXISTS "assistant_message_id" text;
  ALTER TABLE "chat_continuity_events" ADD COLUMN IF NOT EXISTS "terminal_status" text;
  ALTER TABLE "chat_continuity_events" ADD COLUMN IF NOT EXISTS "applied_checkpoint_revision" integer;
  CREATE UNIQUE INDEX IF NOT EXISTS "chat_continuity_kind_command_idx" ON "chat_continuity_events" USING btree ("chat_id","kind","command_id");
  DROP INDEX IF EXISTS "chat_continuity_command_idx";
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.chat_continuity_events'::regclass AND conname = 'chat_continuity_event_v1_shape') THEN
    ALTER TABLE "chat_continuity_events" ADD CONSTRAINT "chat_continuity_event_v1_shape" CHECK ("chat_continuity_events"."version" = 1 and (
      ("chat_continuity_events"."kind" = 'queue_prompt_accepted' and "chat_continuity_events"."queue_after_count" is not null and "chat_continuity_events"."queue_after_count" between 1 and 20 and "chat_continuity_events"."assistant_message_id" is null and "chat_continuity_events"."terminal_status" is null and "chat_continuity_events"."applied_checkpoint_revision" is null)
      or
      ("chat_continuity_events"."kind" = 'assistant_terminal_settled' and "chat_continuity_events"."queue_after_count" is null and "chat_continuity_events"."assistant_message_id" is not null and octet_length("chat_continuity_events"."assistant_message_id") between 1 and 256 and "chat_continuity_events"."terminal_status" is not null and "chat_continuity_events"."terminal_status" in ('completed', 'failed') and "chat_continuity_events"."applied_checkpoint_revision" is not null and "chat_continuity_events"."applied_checkpoint_revision" >= 0)
    ));
  END IF;
END;
$continuity_migration$;
