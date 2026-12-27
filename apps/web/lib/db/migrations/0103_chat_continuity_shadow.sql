CREATE TABLE "chat_continuity_events" (
	"chat_id" text NOT NULL,
	"sequence" bigint NOT NULL,
	"tenant_id" text NOT NULL,
	"version" integer NOT NULL,
	"kind" text NOT NULL,
	"command_id" text NOT NULL,
	"payload_hash" text NOT NULL,
	"queue_after_count" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chat_continuity_events_chat_id_sequence_pk" PRIMARY KEY("chat_id","sequence"),
	CONSTRAINT "chat_continuity_event_sequence_positive" CHECK ("chat_continuity_events"."sequence" > 0),
	CONSTRAINT "chat_continuity_event_v1_kind" CHECK ("chat_continuity_events"."version" = 1 and "chat_continuity_events"."kind" = 'queue_prompt_accepted'),
	CONSTRAINT "chat_continuity_event_command_bound" CHECK (octet_length("chat_continuity_events"."command_id") between 1 and 256),
	CONSTRAINT "chat_continuity_event_hash_format" CHECK ("chat_continuity_events"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "chat_continuity_event_queue_count" CHECK ("chat_continuity_events"."queue_after_count" between 1 and 20)
);
--> statement-breakpoint
CREATE TABLE "chat_continuity_heads" (
	"chat_id" text PRIMARY KEY NOT NULL,
	"last_sequence" bigint NOT NULL,
	CONSTRAINT "chat_continuity_head_positive" CHECK ("chat_continuity_heads"."last_sequence" > 0)
);
--> statement-breakpoint
ALTER TABLE "chat_continuity_events" ADD CONSTRAINT "chat_continuity_events_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_continuity_heads" ADD CONSTRAINT "chat_continuity_heads_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_continuity_command_idx" ON "chat_continuity_events" USING btree ("chat_id","command_id");