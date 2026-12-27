-- Additive shared credit authority; atomic despite legacy statement-autocommit.
-- No runtime activation. Replay is accepted only for the exact completed schema.
DO $$
DECLARE
  holds_oid regclass;
  lots_oid regclass;
  owner_index_oid regclass;
  actual_digest text;
  original_search_path text;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('entry:0110_shared_credit_authority',0));
  -- Do not wait indefinitely on active billing transactions.
  PERFORM pg_catalog.set_config('lock_timeout','5s',true);
  holds_oid := pg_catalog.to_regclass('public.credit_operation_holds');
  lots_oid := pg_catalog.to_regclass('public.credit_operation_hold_lots');
  owner_index_oid := pg_catalog.to_regclass('public.credit_lots_id_owner_idx');
  IF holds_oid IS NOT NULL OR lots_oid IS NOT NULL OR owner_index_oid IS NOT NULL THEN
    IF holds_oid IS NULL OR lots_oid IS NULL OR owner_index_oid IS NULL THEN
      RAISE EXCEPTION 'Credit 0110 partial schema; refusing reconciliation';
    END IF;
    IF (SELECT count(*) FROM pg_catalog.pg_class WHERE oid IN (holds_oid,lots_oid) AND relkind='r' AND NOT relispartition) <> 2 THEN
      RAISE EXCEPTION 'Credit 0110 existing relation is not an ordinary table; refusing reconciliation';
    END IF;
    LOCK TABLE public.credit_lots, public.credit_operation_holds, public.credit_operation_hold_lots IN ACCESS EXCLUSIVE MODE;
  ELSE
  IF pg_catalog.to_regclass('public.users') IS NULL OR pg_catalog.to_regclass('public.credit_lots') IS NULL THEN
    RAISE EXCEPTION 'Credit 0110 prerequisite relations missing; refusing reconciliation';
  END IF;
CREATE TABLE "public"."credit_operation_hold_lots" (
	"hold_id" text NOT NULL,
	"owner" text NOT NULL,
	"lot_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"reserved_cents" integer NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "credit_operation_hold_lots_hold_id_sequence_pk" PRIMARY KEY("hold_id","sequence"),
	CONSTRAINT "credit_operation_hold_lots_positive" CHECK ("credit_operation_hold_lots"."sequence">=0 AND "credit_operation_hold_lots"."sequence"<256 AND "credit_operation_hold_lots"."reserved_cents">0)
);

CREATE TABLE "public"."credit_operation_holds" (
	"id" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"attempt" text NOT NULL,
	"producer" text NOT NULL,
	"model" text NOT NULL,
	"tariff" text NOT NULL,
	"maximum_micros" integer NOT NULL,
	"state" text NOT NULL,
	"receipt_key" text,
	"receipt_digest" text,
	"billed_micros" integer,
	"charged_cents" integer,
	"balance_after" integer,
	"blocked_reason" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"dispatched_at" timestamp,
	"receipt_recorded_at" timestamp,
	"settled_at" timestamp,
	CONSTRAINT "credit_operation_holds_max_positive" CHECK ("credit_operation_holds"."maximum_micros">0),
	CONSTRAINT "credit_operation_holds_identity_shape" CHECK ("credit_operation_holds"."id" ~ '^[a-f0-9]{64}$' AND "credit_operation_holds"."tariff" ~ '^[a-f0-9]{64}$' AND length("credit_operation_holds"."attempt") BETWEEN 1 AND 192 AND length("credit_operation_holds"."model") BETWEEN 1 AND 192 AND "credit_operation_holds"."producer" IN ('language','image','sandbox','compaction','other')),
	CONSTRAINT "credit_operation_holds_dispatch_shape" CHECK ((("credit_operation_holds"."state" IN ('held','cancelled') AND "credit_operation_holds"."dispatched_at" IS NULL) OR ("credit_operation_holds"."state" IN ('dispatched','unknown','settled','blocked') AND "credit_operation_holds"."dispatched_at" IS NOT NULL))),
	CONSTRAINT "credit_operation_holds_receipt_shape" CHECK ((("credit_operation_holds"."state" IN ('settled','blocked') AND "credit_operation_holds"."receipt_key" IS NOT NULL AND "credit_operation_holds"."receipt_key" ~ '^[a-f0-9]{64}$' AND "credit_operation_holds"."receipt_digest" IS NOT NULL AND "credit_operation_holds"."receipt_digest" ~ '^[a-f0-9]{64}$' AND "credit_operation_holds"."billed_micros" IS NOT NULL AND "credit_operation_holds"."billed_micros">=0 AND "credit_operation_holds"."receipt_recorded_at" IS NOT NULL) OR ("credit_operation_holds"."state" NOT IN ('settled','blocked') AND "credit_operation_holds"."receipt_key" IS NULL AND "credit_operation_holds"."receipt_digest" IS NULL AND "credit_operation_holds"."billed_micros" IS NULL AND "credit_operation_holds"."receipt_recorded_at" IS NULL))),
	CONSTRAINT "credit_operation_holds_terminal_shape" CHECK ((("credit_operation_holds"."state"='settled' AND "credit_operation_holds"."charged_cents" IS NOT NULL AND "credit_operation_holds"."charged_cents">=0 AND "credit_operation_holds"."balance_after" IS NOT NULL AND "credit_operation_holds"."billed_micros"<="credit_operation_holds"."maximum_micros" AND "credit_operation_holds"."settled_at" IS NOT NULL AND "credit_operation_holds"."blocked_reason" IS NULL) OR ("credit_operation_holds"."state"='blocked' AND "credit_operation_holds"."charged_cents" IS NULL AND "credit_operation_holds"."balance_after" IS NULL AND "credit_operation_holds"."settled_at" IS NULL AND "credit_operation_holds"."blocked_reason" IS NOT NULL) OR ("credit_operation_holds"."state" NOT IN ('settled','blocked') AND "credit_operation_holds"."charged_cents" IS NULL AND "credit_operation_holds"."balance_after" IS NULL AND "credit_operation_holds"."settled_at" IS NULL AND "credit_operation_holds"."blocked_reason" IS NULL)))
);

CREATE UNIQUE INDEX "credit_operation_hold_lots_identity_idx" ON "public"."credit_operation_hold_lots" USING btree ("hold_id","lot_id");

CREATE INDEX "credit_operation_hold_lots_owner_lot_idx" ON "public"."credit_operation_hold_lots" USING btree ("owner","lot_id");

CREATE UNIQUE INDEX "credit_operation_holds_owner_attempt_idx" ON "public"."credit_operation_holds" USING btree ("owner","attempt");

CREATE UNIQUE INDEX "credit_operation_holds_id_owner_idx" ON "public"."credit_operation_holds" USING btree ("id","owner");

CREATE UNIQUE INDEX "credit_operation_holds_receipt_key_idx" ON "public"."credit_operation_holds" USING btree ("receipt_key");

CREATE INDEX "credit_operation_holds_owner_state_idx" ON "public"."credit_operation_holds" USING btree ("owner","state");

CREATE UNIQUE INDEX "credit_lots_id_owner_idx" ON "public"."credit_lots" USING btree ("id","user_id");

ALTER TABLE "public"."credit_operation_hold_lots" ADD CONSTRAINT "credit_operation_hold_lots_hold_owner_fk" FOREIGN KEY ("hold_id","owner") REFERENCES "public"."credit_operation_holds"("id","owner") ON DELETE cascade ON UPDATE no action;

ALTER TABLE "public"."credit_operation_hold_lots" ADD CONSTRAINT "credit_operation_hold_lots_lot_owner_fk" FOREIGN KEY ("lot_id","owner") REFERENCES "public"."credit_lots"("id","user_id") ON DELETE no action ON UPDATE no action;

ALTER TABLE "public"."credit_operation_holds" ADD CONSTRAINT "credit_operation_holds_owner_users_id_fk" FOREIGN KEY ("owner") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
    original_search_path := pg_catalog.current_setting('search_path');
    PERFORM pg_catalog.set_config('search_path','pg_catalog, public',true);
    WITH rels AS (
      SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relispartition,
             c.relrowsecurity, c.relforcerowsecurity
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('credit_operation_holds','credit_operation_hold_lots')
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
        'ownerIndex', (SELECT jsonb_build_array(c.relname, i.indisunique, i.indisprimary, i.indisvalid, i.indisready, i.indislive,pg_catalog.pg_get_indexdef(i.indexrelid),pg_catalog.pg_get_expr(i.indpred,i.indrelid)) FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=pg_catalog.to_regclass('public.credit_lots') AND c.relname='credit_lots_id_owner_idx'),
        'customTriggers', (SELECT count(*) FROM rels r JOIN pg_catalog.pg_trigger t ON t.tgrelid=r.oid WHERE NOT t.tgisinternal),
        'policies', (SELECT count(*) FROM rels r JOIN pg_catalog.pg_policy p ON p.polrelid=r.oid)
      ) AS shape
    )
    SELECT encode(sha256(convert_to(shape::text,'UTF8')),'hex')  INTO actual_digest FROM signature;
    PERFORM pg_catalog.set_config('search_path',original_search_path,true);
    IF actual_digest IS DISTINCT FROM 'b0dae9ea2578844fc96f54773a1a17d245e05b8e737e50e8cc8611b5d657979b' THEN
      RAISE EXCEPTION 'Credit 0110 existing schema does not match completed shape; refusing reconciliation';
    END IF;
EXCEPTION
  WHEN SQLSTATE '42P01' OR SQLSTATE '42P06' OR SQLSTATE '42P07' OR SQLSTATE '42701' OR SQLSTATE '42703' OR SQLSTATE '42710' THEN
    -- Legacy reconcileLegacySchema treats these codes as harmless per-statement
    -- replay. In this whole atomic migration they mean partial/conflicting DDL;
    -- convert to a non-ignorable error so a rolled-back block cannot be recorded.
    RAISE EXCEPTION 'Credit 0110 unexpected DDL conflict; refusing reconciliation' USING ERRCODE='P0001';
END $$;
