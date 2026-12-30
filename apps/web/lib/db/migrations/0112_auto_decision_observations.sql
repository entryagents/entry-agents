CREATE TABLE "auto_decision_observations" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"session_id" text NOT NULL,
	"user_message_id" text NOT NULL,
	"assistant_message_id" text NOT NULL,
	"origin_workflow_run_id" text NOT NULL,
	"observation" jsonb NOT NULL,
	"training_eligible" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp DEFAULT (now() + interval '30 days') NOT NULL,
	CONSTRAINT "auto_decision_training_disabled" CHECK (NOT "auto_decision_observations"."training_eligible")
);
--> statement-breakpoint
ALTER TABLE "auto_decision_observations" ADD CONSTRAINT "auto_decision_observations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auto_decision_observations" ADD CONSTRAINT "auto_decision_observations_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auto_decision_observations" ADD CONSTRAINT "auto_decision_observations_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auto_decision_observations" ADD CONSTRAINT "auto_decision_observations_user_message_id_chat_messages_id_fk" FOREIGN KEY ("user_message_id") REFERENCES "public"."chat_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "auto_decision_owner_turn_unique" ON "auto_decision_observations" USING btree ("user_id","chat_id","user_message_id");--> statement-breakpoint
CREATE INDEX "auto_decision_expiration_idx" ON "auto_decision_observations" USING btree ("expires_at");