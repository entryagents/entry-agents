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
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('entry:0106_ingress_attempt_foundation', 0));
  head_oid := pg_catalog.to_regclass('public.chat_ingress_attempt_heads');
  attempt_oid := pg_catalog.to_regclass('public.chat_ingress_attempts');
  IF head_oid IS NOT NULL OR attempt_oid IS NOT NULL THEN
    IF head_oid IS NULL OR attempt_oid IS NULL THEN
      RAISE EXCEPTION 'Ingress 0106 has partial existing schema; refusing reconciliation';
    END IF;
    IF (SELECT count(*) FROM pg_catalog.pg_class
        WHERE oid IN (head_oid, attempt_oid) AND relkind = 'r' AND NOT relispartition) <> 2 THEN
      RAISE EXCEPTION 'Ingress 0106 existing relations are not ordinary tables; refusing reconciliation';
    END IF;
    LOCK TABLE public.chat_ingress_attempt_heads, public.chat_ingress_attempts IN ACCESS EXCLUSIVE MODE;
    original_search_path := pg_catalog.current_setting('search_path');
    PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);
    -- Fingerprint of catalog structure only from the exact fresh DDL on
    -- PostgreSQL 17: 17 ordered columns incl. types/defaults/nullability/
    -- collation, 7 FK/PK/check definitions incl. validation and deferral,
    -- 7 index definitions incl. uniqueness, validity and partial predicates,
    -- ordinary persistent table shape, and no custom triggers/RLS policies.
    -- PG18's NOT NULL constraints are redundant with attnotnull. A changed
    -- server deparser may conservatively reject replay; do not auto-bless.
    WITH rels AS (
      SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relispartition,
             c.relrowsecurity, c.relforcerowsecurity
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('chat_ingress_attempt_heads', 'chat_ingress_attempts')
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
    IF actual_digest IS DISTINCT FROM '041f57077f2e4314c92c1b8abc83a11718a657c18c15e2f01bec4fc2cdc5fa47' THEN
      RAISE EXCEPTION 'Ingress 0106 existing schema does not match completed shape; refusing reconciliation';
    END IF;
    RETURN;
  END IF;
CREATE TABLE "public"."chat_ingress_attempt_heads" (
	"chat_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"session_id" text NOT NULL,
	"ownership_epoch" uuid DEFAULT gen_random_uuid() NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "chat_ingress_revision_safe" CHECK ("chat_ingress_attempt_heads"."revision" between 0 and 9007199254740991)
);

CREATE TABLE "public"."chat_ingress_attempts" (
	"chat_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"command_id" text NOT NULL,
	"user_message_id" text NOT NULL,
	"payload_hash" text NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"prepared" boolean DEFAULT false NOT NULL,
	"reservation_id" text,
	"run_id" text,
	"gate_id" text,
	"hook_recovery_invalidated" boolean DEFAULT false NOT NULL,
	CONSTRAINT "chat_ingress_attempts_chat_id_attempt_id_pk" PRIMARY KEY("chat_id","attempt_id"),
	CONSTRAINT "chat_ingress_identity_bound" CHECK (octet_length("chat_ingress_attempts"."attempt_id") between 1 and 256 and octet_length("chat_ingress_attempts"."command_id") between 1 and 256 and "chat_ingress_attempts"."attempt_id" <> "chat_ingress_attempts"."command_id" and octet_length("chat_ingress_attempts"."user_message_id") between 1 and 256 and "chat_ingress_attempts"."payload_hash" ~ '^[0-9a-f]{64}$' and "chat_ingress_attempts"."mode" in ('new','regenerate') and ("chat_ingress_attempts"."reservation_id" is null or octet_length("chat_ingress_attempts"."reservation_id") between 1 and 256) and ("chat_ingress_attempts"."run_id" is null or octet_length("chat_ingress_attempts"."run_id") between 1 and 256) and ("chat_ingress_attempts"."gate_id" is null or octet_length("chat_ingress_attempts"."gate_id") between 1 and 256)),
	CONSTRAINT "chat_ingress_state_shape" CHECK ((
      ("chat_ingress_attempts"."status" = 'pending' and not "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is null and "chat_ingress_attempts"."run_id" is null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" = 'prepared' and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is null and "chat_ingress_attempts"."run_id" is null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" in ('dispatching','dispatch_unknown') and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and "chat_ingress_attempts"."run_id" is null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" = 'run_bound' and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and "chat_ingress_attempts"."run_id" is not null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" = 'running' and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and "chat_ingress_attempts"."run_id" is not null and "chat_ingress_attempts"."gate_id" is not null)
      or ("chat_ingress_attempts"."status" = 'cancel_requested' and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and ("chat_ingress_attempts"."gate_id" is null or "chat_ingress_attempts"."run_id" is not null))
      or ("chat_ingress_attempts"."status" in ('cancelled','failed') and "chat_ingress_attempts"."reservation_id" is null and "chat_ingress_attempts"."run_id" is null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" in ('cancelled','failed','completed') and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and "chat_ingress_attempts"."run_id" is not null)
    ) and (not "chat_ingress_attempts"."hook_recovery_invalidated" or "chat_ingress_attempts"."reservation_id" is not null))
);

ALTER TABLE "public"."chat_ingress_attempt_heads" ADD CONSTRAINT "chat_ingress_attempt_heads_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "public"."chat_ingress_attempts" ADD CONSTRAINT "chat_ingress_attempt_head_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chat_ingress_attempt_heads"("chat_id") ON DELETE cascade ON UPDATE no action;
CREATE UNIQUE INDEX "chat_ingress_command_idx" ON "public"."chat_ingress_attempts" USING btree ("chat_id","command_id");
CREATE INDEX "chat_ingress_message_idx" ON "public"."chat_ingress_attempts" USING btree ("chat_id","user_message_id");
CREATE UNIQUE INDEX "chat_ingress_one_open_idx" ON "public"."chat_ingress_attempts" USING btree ("chat_id") WHERE "chat_ingress_attempts"."status" not in ('cancelled','completed','failed');
CREATE UNIQUE INDEX "chat_ingress_reservation_idx" ON "public"."chat_ingress_attempts" USING btree ("chat_id","reservation_id") WHERE "chat_ingress_attempts"."reservation_id" is not null;
CREATE UNIQUE INDEX "chat_ingress_run_idx" ON "public"."chat_ingress_attempts" USING btree ("run_id") WHERE "chat_ingress_attempts"."run_id" is not null;
END $$;
