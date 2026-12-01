CREATE TABLE IF NOT EXISTS "client_telemetry_events" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"visitor_hash" text,
	"event_type" text NOT NULL,
	"path" text NOT NULL,
	"referrer" text,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"country" text,
	"city" text,
	"device_type" text,
	"browser" text,
	"os" text,
	"viewport" text,
	"theme" text,
	"network_type" text,
	"error_message" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_viewport" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_screen" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_theme" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_network_type" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "utm_source" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "utm_medium" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "utm_campaign" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "client_telemetry_events" ADD CONSTRAINT "client_telemetry_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "client_telemetry_events_type_created_idx" ON "client_telemetry_events" USING btree ("event_type","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "client_telemetry_events_user_created_idx" ON "client_telemetry_events" USING btree ("user_id","created_at");