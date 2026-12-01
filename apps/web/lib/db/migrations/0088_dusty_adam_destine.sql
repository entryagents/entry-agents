ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "ttfb_ms" integer;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "fcp_ms" integer;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "lcp_ms" integer;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "cls" real;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "inp_ms" integer;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "time_on_page_ms" integer;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "cpu_cores" integer;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "memory_gb" real;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "pixel_ratio" real;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "client_timezone" text;--> statement-breakpoint
ALTER TABLE "client_telemetry_events" ADD COLUMN IF NOT EXISTS "reduced_motion" boolean;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_cpu_cores" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_memory_gb" real;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_pixel_ratio" real;