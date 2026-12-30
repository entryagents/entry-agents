CREATE TABLE "chat_segment_handoff_intents" (
	"source_run_id" text PRIMARY KEY NOT NULL,
	"intent_id" uuid NOT NULL,
	"hook_token" text NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"assistant_id" text NOT NULL,
	"next_step_offset" integer NOT NULL,
	"launch_digest" text NOT NULL,
	"checkpoint_digest" text NOT NULL,
	"checkpoint_revision" integer NOT NULL,
	"state" text NOT NULL,
	"successor_run_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chat_segment_handoff_intents_intent_id_unique" UNIQUE("intent_id"),
	CONSTRAINT "chat_segment_handoff_intents_hook_token_unique" UNIQUE("hook_token"),
	CONSTRAINT "chat_segment_handoff_intents_successor_run_id_unique" UNIQUE("successor_run_id"),
	CONSTRAINT "segment_handoff_identity_bound" CHECK (octet_length("chat_segment_handoff_intents"."source_run_id") between 1 and 256 and octet_length("chat_segment_handoff_intents"."assistant_id") between 1 and 256 and octet_length("chat_segment_handoff_intents"."hook_token") between 16 and 128 and "chat_segment_handoff_intents"."next_step_offset">=0 and "chat_segment_handoff_intents"."checkpoint_revision">=0 and "chat_segment_handoff_intents"."launch_digest" ~ '^[0-9a-f]{64}$' and "chat_segment_handoff_intents"."checkpoint_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "segment_handoff_state_shape" CHECK (("chat_segment_handoff_intents"."state"='starting' and "chat_segment_handoff_intents"."successor_run_id" is null) or ("chat_segment_handoff_intents"."state"='bound' and "chat_segment_handoff_intents"."successor_run_id" is not null and "chat_segment_handoff_intents"."successor_run_id"<>"chat_segment_handoff_intents"."source_run_id" and octet_length("chat_segment_handoff_intents"."successor_run_id") between 1 and 256))
);
--> statement-breakpoint
ALTER TABLE "chat_segment_handoff_intents" ADD CONSTRAINT "chat_segment_handoff_intents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_segment_handoff_intents" ADD CONSTRAINT "chat_segment_handoff_intents_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_segment_handoff_intents" ADD CONSTRAINT "chat_segment_handoff_intents_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "segment_handoff_chat_idx" ON "chat_segment_handoff_intents" USING btree ("chat_id");