ALTER TABLE "projects" ADD COLUMN "sandbox_size" text DEFAULT '1x4' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "sandbox_size_mode" text DEFAULT 'session_boost' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "billing_anchor_at" timestamp;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "current_period_start" timestamp;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "current_period_end" timestamp;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "subscription_status" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "cancel_at_period_end" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "auto_step_down_on_overflow" boolean DEFAULT true NOT NULL;