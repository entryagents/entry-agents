CREATE TABLE "scheduled_automation_occurrences" (
	"id" uuid PRIMARY KEY NOT NULL,
	"automation_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"scheduled_at" timestamp NOT NULL,
	"scheduler_run_id" text NOT NULL,
	"deployment_id" text NOT NULL,
	"proposed_next_at" timestamp NOT NULL,
	"automation_run_id" text,
	"session_id" text,
	"chat_id" text,
	"user_message_id" text,
	"task_digest" text NOT NULL,
	"message_digest" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "scheduled_automation_occurrences_automation_run_id_unique" UNIQUE("automation_run_id"),
	CONSTRAINT "scheduled_automation_occurrences_session_id_unique" UNIQUE("session_id"),
	CONSTRAINT "scheduled_automation_occurrences_chat_id_unique" UNIQUE("chat_id"),
	CONSTRAINT "scheduled_automation_occurrences_user_message_id_unique" UNIQUE("user_message_id"),
	CONSTRAINT "scheduled_occurrence_identity_shape" CHECK ("scheduled_automation_occurrences"."proposed_next_at" > "scheduled_automation_occurrences"."scheduled_at" and "scheduled_automation_occurrences"."scheduler_run_id" ~ '^wrun_[0-9A-HJKMNP-TV-Z]{26}$' and "scheduled_automation_occurrences"."deployment_id" ~ '^entry-[a-f0-9]{40}$' and "scheduled_automation_occurrences"."task_digest" ~ '^[0-9a-f]{64}$' and "scheduled_automation_occurrences"."message_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "scheduled_automation_occurrences" ADD CONSTRAINT "scheduled_automation_occurrences_automation_id_automations_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_automation_occurrences" ADD CONSTRAINT "scheduled_automation_occurrences_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_automation_occurrences" ADD CONSTRAINT "scheduled_automation_occurrences_automation_run_id_automation_runs_id_fk" FOREIGN KEY ("automation_run_id") REFERENCES "public"."automation_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_automation_occurrences" ADD CONSTRAINT "scheduled_automation_occurrences_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_automation_occurrences" ADD CONSTRAINT "scheduled_automation_occurrences_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_automation_occurrences" ADD CONSTRAINT "scheduled_automation_occurrences_user_message_id_chat_messages_id_fk" FOREIGN KEY ("user_message_id") REFERENCES "public"."chat_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scheduled_occurrence_unresolved_idx" ON "scheduled_automation_occurrences" USING btree ("automation_id");