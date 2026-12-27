-- Unwired foundation: all new tables and constraints commit together, even
-- under the legacy statement-autocommit migration reconciler.
DO $$
BEGIN
CREATE TABLE "chat_ingress_attempt_heads" (
	"chat_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"session_id" text NOT NULL,
	"ownership_epoch" uuid DEFAULT gen_random_uuid() NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "chat_ingress_revision_safe" CHECK ("chat_ingress_attempt_heads"."revision" between 0 and 9007199254740991)
);

CREATE TABLE "chat_ingress_attempts" (
	"chat_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"command_id" text NOT NULL,
	"user_message_id" text NOT NULL,
	"payload_hash" text NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"prepared" boolean DEFAULT false NOT NULL,
	"reservation_id" text,
	"run_id" text,
	"gate_id" text,
	"hook_recovery_invalidated" boolean DEFAULT false NOT NULL,
	CONSTRAINT "chat_ingress_attempts_chat_id_attempt_id_pk" PRIMARY KEY("chat_id","attempt_id"),
	CONSTRAINT "chat_ingress_identity_bound" CHECK (octet_length("chat_ingress_attempts"."attempt_id") between 1 and 256 and octet_length("chat_ingress_attempts"."command_id") between 1 and 256 and "chat_ingress_attempts"."attempt_id" <> "chat_ingress_attempts"."command_id" and octet_length("chat_ingress_attempts"."user_message_id") between 1 and 256 and "chat_ingress_attempts"."payload_hash" ~ '^[0-9a-f]{64}$' and "chat_ingress_attempts"."mode" in ('new','regenerate') and ("chat_ingress_attempts"."reservation_id" is null or octet_length("chat_ingress_attempts"."reservation_id") between 1 and 256) and ("chat_ingress_attempts"."run_id" is null or octet_length("chat_ingress_attempts"."run_id") between 1 and 256) and ("chat_ingress_attempts"."gate_id" is null or octet_length("chat_ingress_attempts"."gate_id") between 1 and 256)),
	CONSTRAINT "chat_ingress_state_shape" CHECK ((
      ("chat_ingress_attempts"."status" = 'pending' and not "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is null and "chat_ingress_attempts"."run_id" is null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" = 'prepared' and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is null and "chat_ingress_attempts"."run_id" is null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" in ('dispatching','dispatch_unknown') and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and "chat_ingress_attempts"."run_id" is null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" = 'run_bound' and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and "chat_ingress_attempts"."run_id" is not null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" = 'running' and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and "chat_ingress_attempts"."run_id" is not null and "chat_ingress_attempts"."gate_id" is not null)
      or ("chat_ingress_attempts"."status" = 'cancel_requested' and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and ("chat_ingress_attempts"."gate_id" is null or "chat_ingress_attempts"."run_id" is not null))
      or ("chat_ingress_attempts"."status" in ('cancelled','failed') and "chat_ingress_attempts"."reservation_id" is null and "chat_ingress_attempts"."run_id" is null and "chat_ingress_attempts"."gate_id" is null)
      or ("chat_ingress_attempts"."status" in ('cancelled','failed','completed') and "chat_ingress_attempts"."prepared" and "chat_ingress_attempts"."reservation_id" is not null and "chat_ingress_attempts"."run_id" is not null)
    ) and (not "chat_ingress_attempts"."hook_recovery_invalidated" or "chat_ingress_attempts"."reservation_id" is not null))
);

ALTER TABLE "chat_ingress_attempt_heads" ADD CONSTRAINT "chat_ingress_attempt_heads_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "chat_ingress_attempts" ADD CONSTRAINT "chat_ingress_attempt_head_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chat_ingress_attempt_heads"("chat_id") ON DELETE cascade ON UPDATE no action;
CREATE UNIQUE INDEX "chat_ingress_command_idx" ON "chat_ingress_attempts" USING btree ("chat_id","command_id");
CREATE INDEX "chat_ingress_message_idx" ON "chat_ingress_attempts" USING btree ("chat_id","user_message_id");
CREATE UNIQUE INDEX "chat_ingress_one_open_idx" ON "chat_ingress_attempts" USING btree ("chat_id") WHERE "chat_ingress_attempts"."status" not in ('cancelled','completed','failed');
CREATE UNIQUE INDEX "chat_ingress_reservation_idx" ON "chat_ingress_attempts" USING btree ("chat_id","reservation_id") WHERE "chat_ingress_attempts"."reservation_id" is not null;
CREATE UNIQUE INDEX "chat_ingress_run_idx" ON "chat_ingress_attempts" USING btree ("run_id") WHERE "chat_ingress_attempts"."run_id" is not null;
END $$;
