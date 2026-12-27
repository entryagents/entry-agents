-- Unwired foundation: all new tables and constraints commit together,
-- even under the legacy statement-autocommit migration reconciler. A
-- crash after this statement but before its recorded acknowledgement can
-- replay only the exact completed shape (never silently accept drift).
DO $$
DECLARE
  head_oid regclass;
  attempt_oid regclass;
  actual_digest text;
  original_search_path text;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('entry:0107_compaction_publication_foundation', 0));
  head_oid := pg_catalog.to_regclass('public.chat_compaction_publication_heads');
  attempt_oid := pg_catalog.to_regclass('public.chat_compaction_attempts');
  IF head_oid IS NOT NULL OR attempt_oid IS NOT NULL THEN
    IF head_oid IS NULL OR attempt_oid IS NULL THEN
      RAISE EXCEPTION 'Compaction 0107 has partial existing schema; refusing reconciliation';
    END IF;
    IF (SELECT count(*) FROM pg_catalog.pg_class
        WHERE oid IN (head_oid, attempt_oid) AND relkind = 'r' AND NOT relispartition) <> 2 THEN
      RAISE EXCEPTION 'Compaction 0107 existing relations are not ordinary tables; refusing reconciliation';
    END IF;
    LOCK TABLE public.chat_compaction_publication_heads, public.chat_compaction_attempts IN ACCESS EXCLUSIVE MODE;
    original_search_path := pg_catalog.current_setting('search_path');
    PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);
    -- Fingerprint of catalog structure only from the exact fresh DDL on
    -- PostgreSQL 17: 25 ordered columns incl. types/defaults/nullability/
    -- collation, 7 FK/PK/check definitions incl. validation and deferral,
    -- 6 index definitions incl. uniqueness, validity and partial predicates,
    -- ordinary persistent table shape, and no custom triggers/RLS policies.
    -- PG18's NOT NULL constraints are redundant with attnotnull. A changed
    -- server deparser may conservatively reject replay; do not auto-bless.
    WITH rels AS (
      SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relispartition,
             c.relrowsecurity, c.relforcerowsecurity
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('chat_compaction_publication_heads', 'chat_compaction_attempts')
    ), signature AS (
      SELECT jsonb_build_object(
        'tables', (SELECT jsonb_agg(jsonb_build_array(relname,relkind,relpersistence,relispartition,relrowsecurity,relforcerowsecurity) ORDER BY relname COLLATE "C") FROM rels),
        'columns', (SELECT jsonb_agg(jsonb_build_array(r.relname,a.attnum,a.attname,pg_catalog.format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_catalog.pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated,cn.nspname,co.collname) ORDER BY r.relname COLLATE "C",a.attnum)
           FROM rels r JOIN pg_catalog.pg_attribute a ON a.attrelid=r.oid
           LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
           LEFT JOIN pg_catalog.pg_collation co ON co.oid=a.attcollation
           LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid=co.collnamespace
           WHERE a.attnum>0 AND NOT a.attisdropped),
        'constraints', (SELECT jsonb_agg(jsonb_build_array(r.relname,c.conname,c.contype,c.convalidated,c.condeferrable,c.condeferred,pg_catalog.pg_get_constraintdef(c.oid,false)) ORDER BY r.relname COLLATE "C",c.conname COLLATE "C")
           FROM rels r JOIN pg_catalog.pg_constraint c ON c.conrelid=r.oid WHERE c.contype <> 'n'),
        'indexes', (SELECT jsonb_agg(jsonb_build_array(r.relname,c.relname,i.indisunique,i.indisprimary,i.indisvalid,i.indisready,i.indislive,pg_catalog.pg_get_indexdef(i.indexrelid),pg_catalog.pg_get_expr(i.indpred,i.indrelid)) ORDER BY r.relname COLLATE "C",c.relname COLLATE "C")
           FROM rels r JOIN pg_catalog.pg_index i ON i.indrelid=r.oid JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid),
        'customTriggers', (SELECT count(*) FROM rels r JOIN pg_catalog.pg_trigger t ON t.tgrelid=r.oid WHERE NOT t.tgisinternal),
        'policies', (SELECT count(*) FROM rels r JOIN pg_catalog.pg_policy p ON p.polrelid=r.oid)
      ) AS shape
    )
    SELECT encode(sha256(convert_to(shape::text,'UTF8')),'hex') INTO actual_digest FROM signature;
    PERFORM pg_catalog.set_config('search_path', original_search_path, true);
    IF actual_digest IS DISTINCT FROM '3e78870ac4eb49a8963137cbff9c79f62ae0e3644bed939d7fea990c97d860b8' THEN
      RAISE EXCEPTION 'Compaction 0107 existing schema does not match completed shape; refusing reconciliation';
    END IF;
    RETURN;
  END IF;
CREATE TABLE "public"."chat_compaction_attempts" (
	"chat_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"attempt_epoch" uuid DEFAULT gen_random_uuid() NOT NULL,
	"command_id" text NOT NULL,
	"kind" text NOT NULL,
	"actor_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"session_id" text NOT NULL,
	"run_id" text,
	"request_hash" text NOT NULL,
	"source_digest" text NOT NULL,
	"prefix_digest" text NOT NULL,
	"lifecycle_digest" text NOT NULL,
	"source_count" integer NOT NULL,
	"boundary_id" text NOT NULL,
	"boundary_count" integer NOT NULL,
	"base_generation" bigint NOT NULL,
	"predecessor_id" text,
	"status" text NOT NULL,
	"result_hash" text,
	"checkpoint_id" text,
	"notice_id" text,
	"published_generation" bigint,
	CONSTRAINT "chat_compaction_attempts_chat_id_attempt_id_pk" PRIMARY KEY("chat_id","attempt_id"),
	CONSTRAINT "chat_compaction_attempt_identity" CHECK (octet_length("chat_compaction_attempts"."attempt_id") between 1 and 256 and octet_length("chat_compaction_attempts"."command_id") between 1 and 256 and "chat_compaction_attempts"."attempt_id" <> "chat_compaction_attempts"."command_id" and octet_length("chat_compaction_attempts"."boundary_id") between 1 and 256 and "chat_compaction_attempts"."request_hash" ~ '^[0-9a-f]{64}$' and "chat_compaction_attempts"."source_digest" ~ '^[0-9a-f]{64}$' and "chat_compaction_attempts"."prefix_digest" ~ '^[0-9a-f]{64}$' and "chat_compaction_attempts"."lifecycle_digest" ~ '^[0-9a-f]{64}$' and "chat_compaction_attempts"."base_generation" >= 0 and "chat_compaction_attempts"."source_count" between 2 and 1024 and "chat_compaction_attempts"."boundary_count" between 1 and "chat_compaction_attempts"."source_count" and (("chat_compaction_attempts"."kind" = 'manual' and "chat_compaction_attempts"."run_id" is null) or ("chat_compaction_attempts"."kind" = 'automatic' and "chat_compaction_attempts"."run_id" is not null and octet_length("chat_compaction_attempts"."run_id") between 1 and 256))),
	CONSTRAINT "chat_compaction_attempt_shape" CHECK ((("chat_compaction_attempts"."status" in ('reserved','dispatched','unknown','stale','failed','cancelled') and "chat_compaction_attempts"."result_hash" is null and "chat_compaction_attempts"."checkpoint_id" is null and "chat_compaction_attempts"."notice_id" is null and "chat_compaction_attempts"."published_generation" is null) or ("chat_compaction_attempts"."status" = 'published' and "chat_compaction_attempts"."result_hash" is not null and "chat_compaction_attempts"."result_hash" ~ '^[0-9a-f]{64}$' and "chat_compaction_attempts"."checkpoint_id" is not null and "chat_compaction_attempts"."notice_id" is not null and "chat_compaction_attempts"."published_generation" is not null and "chat_compaction_attempts"."published_generation" > "chat_compaction_attempts"."base_generation")))
);

CREATE TABLE "public"."chat_compaction_publication_heads" (
	"chat_id" text PRIMARY KEY NOT NULL,
	"generation" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "chat_compaction_generation_nonnegative" CHECK ("chat_compaction_publication_heads"."generation" >= 0)
);

ALTER TABLE "public"."chat_compaction_attempts" ADD CONSTRAINT "chat_compaction_attempt_head_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chat_compaction_publication_heads"("chat_id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "public"."chat_compaction_publication_heads" ADD CONSTRAINT "chat_compaction_publication_heads_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;
CREATE UNIQUE INDEX "chat_compaction_command_idx" ON "public"."chat_compaction_attempts" USING btree ("chat_id","command_id");
CREATE UNIQUE INDEX "chat_compaction_one_manual_idx" ON "public"."chat_compaction_attempts" USING btree ("chat_id") WHERE "chat_compaction_attempts"."kind" = 'manual' and "chat_compaction_attempts"."status" in ('reserved','dispatched','unknown');
CREATE UNIQUE INDEX "chat_compaction_one_auto_idx" ON "public"."chat_compaction_attempts" USING btree ("chat_id","run_id") WHERE "chat_compaction_attempts"."kind" = 'automatic' and "chat_compaction_attempts"."status" in ('reserved','dispatched','unknown');
CREATE UNIQUE INDEX "chat_compaction_generation_idx" ON "public"."chat_compaction_attempts" USING btree ("chat_id","published_generation") WHERE "chat_compaction_attempts"."published_generation" is not null;
END $$;
