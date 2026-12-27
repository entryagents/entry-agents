-- Safe-off image model policy and owner preferences. Atomic even under the
-- legacy statement-autocommit reconciler; replay accepts exact catalog
-- fingerprint only, never a partial table, index, constraint or custom policy.
DO $$
DECLARE
  policy_oid regclass;
  preferences_oid regclass;
  actual_digest text;
  original_search_path text;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('entry:0109_image_model_policy', 0));
  policy_oid := pg_catalog.to_regclass('public.image_model_policies');
  preferences_oid := pg_catalog.to_regclass('public.user_image_model_preferences');
  IF policy_oid IS NOT NULL OR preferences_oid IS NOT NULL THEN
    IF policy_oid IS NULL OR preferences_oid IS NULL THEN
      RAISE EXCEPTION 'Image policy 0109 partial existing schema; refusing reconciliation';
    END IF;
    IF (SELECT count(*) FROM pg_catalog.pg_class
        WHERE oid IN (policy_oid, preferences_oid) AND relkind = 'r' AND NOT relispartition) <> 2 THEN
      RAISE EXCEPTION 'Image policy 0109 existing relation is not an ordinary table; refusing reconciliation';
    END IF;
    LOCK TABLE public.image_model_policies, public.user_image_model_preferences IN ACCESS EXCLUSIVE MODE;
  ELSE
  IF pg_catalog.to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'Image policy 0109 prerequisite users relation missing; refusing reconciliation';
  END IF;
CREATE TABLE "public"."image_model_policies" (
	"id" text PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"policy" jsonb NOT NULL,
	"updated_by" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "image_model_policy_singleton" CHECK ("image_model_policies"."id" = 'singleton'),
	CONSTRAINT "image_model_policy_revision" CHECK ("image_model_policies"."revision" > 0),
	CONSTRAINT "image_model_policy_object" CHECK (jsonb_typeof("image_model_policies"."policy") = 'object')
);


CREATE TABLE "public"."user_image_model_preferences" (
	"user_id" text PRIMARY KEY NOT NULL,
	"model_id" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_image_preference_model_shape" CHECK (("user_image_model_preferences"."model_id" IS NULL OR "user_image_model_preferences"."model_id" ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$'))
);


ALTER TABLE "public"."image_model_policies" ADD CONSTRAINT "image_model_policies_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;

ALTER TABLE "public"."user_image_model_preferences" ADD CONSTRAINT "user_image_model_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
  original_search_path := pg_catalog.current_setting('search_path');
    PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);
    -- Exact fresh PostgreSQL 17 structure, incl. defaults, nullability,
    -- FK/PK/check constraints, indexes, triggers and RLS/policies.
    WITH rels AS (
      SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relispartition,
             c.relrowsecurity, c.relforcerowsecurity
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('image_model_policies', 'user_image_model_preferences')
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
    IF actual_digest IS DISTINCT FROM '8e6eba8478391e817abcb2199867eaf831b09f151c40b644d6999a512646c3ec' THEN
      RAISE EXCEPTION 'Image policy 0109 existing schema does not match completed shape; refusing reconciliation';
    END IF;
EXCEPTION
  WHEN SQLSTATE '42P01' OR SQLSTATE '42P06' OR SQLSTATE '42P07' OR
       SQLSTATE '42701' OR SQLSTATE '42703' OR SQLSTATE '42710' THEN
    -- The legacy reconciler skips these codes for old non-atomic statements.
    -- An atomic block rollback is not applied DDL; fail closed with P0001.
    RAISE EXCEPTION 'Image policy 0109 unexpected DDL conflict; refusing reconciliation'
      USING ERRCODE = 'P0001';
END $$;
