-- Staged V2 receipt only. Keep journal shape change and lifetime FK
-- atomic even under the legacy statement-autocommit reconciler. Exact
-- completed PostgreSQL 17 catalog shape can replay after lost DDL ack;
-- a partial/wrong relation is never silently accepted.
DO $$
DECLARE
  actual_digest text;
  original_search_path text;
  original_lock_timeout text;
  original_lock_timeout_ms integer;
BEGIN
  -- Never wait on another migration owner. The entire DO is one atomic unit
  -- and a busy application leaves the previous schema untouched.
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('entry:0119_queue_materialization_v2', 0)) THEN
    RAISE EXCEPTION 'Queue materialization 0119 migration lock busy' USING ERRCODE = '55P03';
  END IF;
  original_search_path := pg_catalog.current_setting('search_path');
  original_lock_timeout := pg_catalog.current_setting('lock_timeout');
  SELECT setting::integer INTO original_lock_timeout_ms
    FROM pg_catalog.pg_settings WHERE name = 'lock_timeout' AND unit = 'ms';
  -- Cap incidental DDL/catalog lock waits without weakening a stricter
  -- release coordinator timeout. On any error PostgreSQL rolls back this
  -- local setting together with all DDL and acquired locks.
  IF original_lock_timeout_ms IS NULL THEN
    RAISE EXCEPTION 'Queue materialization 0119 cannot verify lock timeout';
  ELSIF original_lock_timeout_ms = 0 OR original_lock_timeout_ms > 1000 THEN
    PERFORM pg_catalog.set_config('lock_timeout', '1000ms', true);
  END IF;
  PERFORM pg_catalog.set_config('search_path', 'public', true);
  -- Queue writers insert/lock chat_messages before appending journal events.
  -- Pre-acquire the FK's referenced-table lock first; NOWAIT on each lock
  -- also refuses the opposite order without leaving a blocking lock chain.
  -- Replay takes the same order, then its binding table, with no waiting.
  LOCK TABLE public.chat_messages IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  LOCK TABLE public.chat_continuity_events IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF pg_catalog.to_regclass('public.chat_queue_materialization_bindings') IS NULL THEN
CREATE TABLE "chat_queue_materialization_bindings" (
	"message_id" text PRIMARY KEY NOT NULL,
	"chat_id" text NOT NULL,
	"sequence" bigint NOT NULL
);

ALTER TABLE "chat_continuity_events" DROP CONSTRAINT "chat_continuity_event_v1_shape";
ALTER TABLE "chat_queue_materialization_bindings" ADD CONSTRAINT "chat_queue_materialization_bindings_message_id_chat_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."chat_messages"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "chat_queue_materialization_bindings" ADD CONSTRAINT "chat_queue_materialization_event_fk" FOREIGN KEY ("chat_id","sequence") REFERENCES "public"."chat_continuity_events"("chat_id","sequence") ON DELETE cascade ON UPDATE no action;
CREATE UNIQUE INDEX "chat_queue_materialization_event_unique" ON "chat_queue_materialization_bindings" USING btree ("chat_id","sequence");
ALTER TABLE "chat_continuity_events" ADD CONSTRAINT "chat_continuity_event_v1_shape" CHECK (("chat_continuity_events"."version" = 1 and (
      ("chat_continuity_events"."kind" = 'queue_prompt_accepted' and "chat_continuity_events"."queue_after_count" is not null and "chat_continuity_events"."queue_after_count" between 1 and 20 and "chat_continuity_events"."assistant_message_id" is null and "chat_continuity_events"."terminal_status" is null and "chat_continuity_events"."applied_checkpoint_revision" is null)
      or
      ("chat_continuity_events"."kind" = 'assistant_terminal_settled' and "chat_continuity_events"."queue_after_count" is null and "chat_continuity_events"."assistant_message_id" is not null and octet_length("chat_continuity_events"."assistant_message_id") between 1 and 256 and "chat_continuity_events"."terminal_status" is not null and "chat_continuity_events"."terminal_status" in ('completed', 'failed') and "chat_continuity_events"."applied_checkpoint_revision" is not null and "chat_continuity_events"."applied_checkpoint_revision" >= 0)
      or
      ("chat_continuity_events"."kind" = 'queued_prompt_materialized' and "chat_continuity_events"."queue_after_count" is not null and "chat_continuity_events"."queue_after_count" >= 0 and "chat_continuity_events"."assistant_message_id" is null and "chat_continuity_events"."terminal_status" is null and "chat_continuity_events"."applied_checkpoint_revision" is null)
    )) or ("chat_continuity_events"."version" = 2 and "chat_continuity_events"."kind" = 'queued_prompt_materialized' and "chat_continuity_events"."queue_after_count" is not null and "chat_continuity_events"."queue_after_count" between 0 and 19 and "chat_continuity_events"."assistant_message_id" is null and "chat_continuity_events"."terminal_status" is null and "chat_continuity_events"."applied_checkpoint_revision" is null));
  ELSE
    LOCK TABLE public.chat_queue_materialization_bindings IN ACCESS EXCLUSIVE MODE NOWAIT;
  END IF;
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);
WITH binding AS (
  SELECT c.oid,c.relkind,c.relpersistence,c.relispartition,c.relrowsecurity,c.relforcerowsecurity
  FROM pg_catalog.pg_class c WHERE c.oid='public.chat_queue_materialization_bindings'::regclass
), shape AS (
  SELECT jsonb_build_object(
    'table',(SELECT jsonb_build_array(relkind,relpersistence,relispartition,relrowsecurity,relforcerowsecurity) FROM binding),
    'columns',(SELECT jsonb_agg(jsonb_build_array(a.attnum,a.attname,pg_catalog.format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_catalog.pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated,cn.nspname,co.collname) ORDER BY a.attnum)
      FROM binding b JOIN pg_catalog.pg_attribute a ON a.attrelid=b.oid LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum LEFT JOIN pg_catalog.pg_collation co ON co.oid=a.attcollation LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid=co.collnamespace WHERE a.attnum>0 AND NOT a.attisdropped),
    'constraints',(SELECT jsonb_agg(jsonb_build_array(c.conname,c.contype,c.convalidated,c.condeferrable,c.condeferred,pg_catalog.pg_get_constraintdef(c.oid,false)) ORDER BY c.conname COLLATE "C")
      FROM binding b JOIN pg_catalog.pg_constraint c ON c.conrelid=b.oid WHERE c.contype <> 'n'),
    'indexes',(SELECT jsonb_agg(jsonb_build_array(c.relname,i.indisunique,i.indisprimary,i.indisvalid,i.indisready,i.indislive,pg_catalog.pg_get_indexdef(i.indexrelid),pg_catalog.pg_get_expr(i.indpred,i.indrelid)) ORDER BY c.relname COLLATE "C")
      FROM binding b JOIN pg_catalog.pg_index i ON i.indrelid=b.oid JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid),
    'customTriggers',(SELECT count(*) FROM binding b JOIN pg_catalog.pg_trigger t ON t.tgrelid=b.oid WHERE NOT t.tgisinternal),
    'policies',(SELECT count(*) FROM binding b JOIN pg_catalog.pg_policy p ON p.polrelid=b.oid),
    'eventConstraint',(SELECT jsonb_build_array(c.convalidated,pg_catalog.pg_get_constraintdef(c.oid,false)) FROM pg_catalog.pg_constraint c WHERE c.conrelid='public.chat_continuity_events'::regclass AND c.conname='chat_continuity_event_v1_shape'),
    'eventUniqueIndex',(SELECT jsonb_build_array(i.indisunique,i.indisvalid,i.indisready,i.indislive,pg_catalog.pg_get_indexdef(i.indexrelid)) FROM pg_catalog.pg_index i WHERE i.indexrelid='public.chat_continuity_kind_command_idx'::regclass)
  ) AS data
)
SELECT encode(sha256(convert_to(data::text,'UTF8')),'hex') INTO actual_digest FROM shape;

  PERFORM pg_catalog.set_config('search_path', original_search_path, true);
  PERFORM pg_catalog.set_config('lock_timeout', original_lock_timeout, true);
  IF actual_digest IS DISTINCT FROM '9ddbc8c73df6ffb9e3d5d0289dbed6ea7de0096ad8df79518b54736f22a8349b' THEN
    RAISE EXCEPTION 'Queue materialization 0119 existing schema does not match completed shape; refusing reconciliation';
  END IF;
END $$;
