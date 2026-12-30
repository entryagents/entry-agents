CREATE TABLE "snap_pilot_consents" (
	"user_id" text PRIMARY KEY NOT NULL,
	"revision" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "snap_runtime_dispatches" (
	"operation_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"user_message_id" text NOT NULL,
	"assistant_message_id" text NOT NULL,
	"origin_workflow_run_id" text NOT NULL,
	"consent_revision" text NOT NULL,
	"baseline_model_id" text NOT NULL,
	"request_body" text,
	"status" text NOT NULL,
	"receipt_id" text,
	"accounted_micros" integer NOT NULL,
	"input_tokens" integer,
	"result" jsonb,
	"fallback_reason" text NOT NULL,
	"training_eligible" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp DEFAULT (now() + interval '30 days') NOT NULL,
	CONSTRAINT "snap_dispatch_request_bound" CHECK (octet_length("snap_runtime_dispatches"."request_body") <= 8192),
	CONSTRAINT "snap_dispatch_training_disabled" CHECK (NOT "snap_runtime_dispatches"."training_eligible"),
	CONSTRAINT "snap_dispatch_sponsor_bounds" CHECK ("snap_runtime_dispatches"."accounted_micros" BETWEEN 0 AND 16000),
	CONSTRAINT "snap_dispatch_receipt_shape" CHECK ((
    ("snap_runtime_dispatches"."status" = 'settled' AND "snap_runtime_dispatches"."receipt_id" IS NOT NULL AND "snap_runtime_dispatches"."input_tokens" IS NOT NULL AND "snap_runtime_dispatches"."input_tokens" BETWEEN 1 AND 393216 AND "snap_runtime_dispatches"."accounted_micros" > 0) OR
    ("snap_runtime_dispatches"."status" IN ('dispatching','unknown') AND "snap_runtime_dispatches"."receipt_id" IS NULL AND "snap_runtime_dispatches"."input_tokens" IS NULL AND "snap_runtime_dispatches"."accounted_micros"=16000) OR
    ("snap_runtime_dispatches"."status" = 'preflight_failed' AND "snap_runtime_dispatches"."receipt_id" IS NULL AND "snap_runtime_dispatches"."input_tokens" IS NULL AND "snap_runtime_dispatches"."accounted_micros"=0)
  ))
);
--> statement-breakpoint
CREATE TABLE "snap_sponsor_budgets" (
	"id" text PRIMARY KEY NOT NULL,
	"cap_micros" integer NOT NULL,
	"accounted_micros" integer DEFAULT 0 NOT NULL,
	"dispatch_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "snap_sponsor_pilot_singleton" CHECK ("snap_sponsor_budgets"."id" = 'native-snap-shadow-v1'),
	CONSTRAINT "snap_sponsor_cap" CHECK ("snap_sponsor_budgets"."cap_micros" BETWEEN 16000 AND 1000000 AND "snap_sponsor_budgets"."accounted_micros" BETWEEN 0 AND "snap_sponsor_budgets"."cap_micros" AND "snap_sponsor_budgets"."dispatch_count" BETWEEN 0 AND 100)
);
--> statement-breakpoint
ALTER TABLE "snap_pilot_consents" ADD CONSTRAINT "snap_pilot_consents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snap_runtime_dispatches" ADD CONSTRAINT "snap_runtime_dispatches_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snap_runtime_dispatches" ADD CONSTRAINT "snap_runtime_dispatches_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snap_runtime_dispatches" ADD CONSTRAINT "snap_runtime_dispatches_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snap_runtime_dispatches" ADD CONSTRAINT "snap_runtime_dispatches_user_message_id_chat_messages_id_fk" FOREIGN KEY ("user_message_id") REFERENCES "public"."chat_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "snap_dispatch_owner_turn_unique" ON "snap_runtime_dispatches" USING btree ("user_id","chat_id","user_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "snap_dispatch_receipt_unique" ON "snap_runtime_dispatches" USING btree ("receipt_id");--> statement-breakpoint
CREATE INDEX "snap_dispatch_expiration_idx" ON "snap_runtime_dispatches" USING btree ("expires_at");