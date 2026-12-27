-- Image-generation foundation: atomic under the legacy statement-autocommit
-- migration reconciler. Replay is allowed only for the exact completed
-- schema; partial or changed tables are never accepted as applied.
DO $$
DECLARE
  rel_oid regclass;
  actual_digest text;
  original_search_path text;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('entry:0108_image_generation_attempts', 0));
  rel_oid := pg_catalog.to_regclass('public.image_generation_attempts');
  IF rel_oid IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid=rel_oid AND relkind='r' AND NOT relispartition) THEN
      RAISE EXCEPTION 'Image 0108 existing relation is not an ordinary table; refusing reconciliation';
    END IF;
    LOCK TABLE public.image_generation_attempts IN ACCESS EXCLUSIVE MODE;
    original_search_path := pg_catalog.current_setting('search_path');
    PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);
    -- Exact fresh PostgreSQL 17 catalog fingerprint. Includes table kind,
    -- columns/defaults/types/nullability, constraints, indexes, triggers
    -- and RLS/policies. A different deparser must fail conservatively.
    WITH rels AS (
      SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relispartition,
             c.relrowsecurity, c.relforcerowsecurity
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'image_generation_attempts'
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
    IF actual_digest IS DISTINCT FROM 'f4ed7b599074086c93669080be9543c8b38f925378c91bd0555c5f7c8b1cab3d' THEN
      RAISE EXCEPTION 'Image 0108 existing schema does not match completed shape; refusing reconciliation';
    END IF;
    RETURN;
  END IF;
  IF pg_catalog.to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'Image 0108 prerequisite users relation missing; refusing reconciliation';
  END IF;
CREATE TABLE "public"."image_generation_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"workflow_run_id" text NOT NULL,
	"message_id" text NOT NULL,
	"model_id" text NOT NULL,
	"provider" text NOT NULL,
	"price_micros" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_receipt_id" text,
	"artifact_key" text,
	"artifact_sha256" text,
	"artifact_bytes" integer,
	"artifact_verified_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"settled_at" timestamp,
	CONSTRAINT "image_attempts_positive_price" CHECK ("image_generation_attempts"."price_micros" > 0),
	CONSTRAINT "image_attempts_artifact_shape" CHECK ((
      ("image_generation_attempts"."artifact_key" IS NULL AND "image_generation_attempts"."artifact_sha256" IS NULL AND "image_generation_attempts"."artifact_bytes" IS NULL AND "image_generation_attempts"."artifact_verified_at" IS NULL) OR
      ("image_generation_attempts"."status" IN ('verified','settled') AND "image_generation_attempts"."artifact_key" IS NOT NULL AND "image_generation_attempts"."artifact_sha256" IS NOT NULL AND "image_generation_attempts"."artifact_bytes" IS NOT NULL AND "image_generation_attempts"."artifact_bytes" > 0 AND "image_generation_attempts"."artifact_bytes" <= 16777216)
    )),
	CONSTRAINT "image_attempts_state_shape" CHECK ((
      ("image_generation_attempts"."status" IN ('claimed','unknown') AND "image_generation_attempts"."gateway_receipt_id" IS NULL AND "image_generation_attempts"."settled_at" IS NULL) OR
      ("image_generation_attempts"."status" = 'verified' AND "image_generation_attempts"."gateway_receipt_id" IS NOT NULL AND "image_generation_attempts"."settled_at" IS NULL) OR
      ("image_generation_attempts"."status" = 'settled' AND "image_generation_attempts"."gateway_receipt_id" IS NOT NULL AND "image_generation_attempts"."settled_at" IS NOT NULL AND "image_generation_attempts"."artifact_key" IS NOT NULL AND "image_generation_attempts"."artifact_sha256" IS NOT NULL AND "image_generation_attempts"."artifact_bytes" IS NOT NULL AND "image_generation_attempts"."artifact_verified_at" IS NOT NULL)
    ))
);


ALTER TABLE "public"."image_generation_attempts" ADD CONSTRAINT "image_generation_attempts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;

CREATE INDEX "image_attempts_owner_status_idx" ON "public"."image_generation_attempts" USING btree ("user_id","status");

CREATE INDEX "image_attempts_run_idx" ON "public"."image_generation_attempts" USING btree ("workflow_run_id","message_id");

CREATE UNIQUE INDEX "image_attempts_gateway_receipt_unique" ON "public"."image_generation_attempts" USING btree ("gateway_receipt_id");
END $$;
