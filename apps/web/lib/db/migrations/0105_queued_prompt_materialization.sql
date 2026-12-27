-- Replace the shape constraint in one atomic ALTER even in the legacy
-- migration reconciler (which otherwise runs breakpoints individually).
ALTER TABLE "chat_continuity_events" DROP CONSTRAINT IF EXISTS "chat_continuity_event_v1_shape",
ADD CONSTRAINT "chat_continuity_event_v1_shape" CHECK ("chat_continuity_events"."version" = 1 and (
      ("chat_continuity_events"."kind" = 'queue_prompt_accepted' and "chat_continuity_events"."queue_after_count" is not null and "chat_continuity_events"."queue_after_count" between 1 and 20 and "chat_continuity_events"."assistant_message_id" is null and "chat_continuity_events"."terminal_status" is null and "chat_continuity_events"."applied_checkpoint_revision" is null)
      or
      ("chat_continuity_events"."kind" = 'assistant_terminal_settled' and "chat_continuity_events"."queue_after_count" is null and "chat_continuity_events"."assistant_message_id" is not null and octet_length("chat_continuity_events"."assistant_message_id") between 1 and 256 and "chat_continuity_events"."terminal_status" is not null and "chat_continuity_events"."terminal_status" in ('completed', 'failed') and "chat_continuity_events"."applied_checkpoint_revision" is not null and "chat_continuity_events"."applied_checkpoint_revision" >= 0)
      or
      ("chat_continuity_events"."kind" = 'queued_prompt_materialized' and "chat_continuity_events"."queue_after_count" is not null and "chat_continuity_events"."queue_after_count" >= 0 and "chat_continuity_events"."assistant_message_id" is null and "chat_continuity_events"."terminal_status" is null and "chat_continuity_events"."applied_checkpoint_revision" is null)
    ));