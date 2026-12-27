CREATE TABLE "image_generation_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"workflow_run_id" text NOT NULL,
	"message_id" text NOT NULL,
	"model_id" text NOT NULL,
	"provider" text NOT NULL,
	"price_micros" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_receipt_id" text,
	"artifact_key" text,
	"artifact_sha256" text,
	"artifact_bytes" integer,
	"artifact_verified_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"settled_at" timestamp,
	CONSTRAINT "image_attempts_positive_price" CHECK ("image_generation_attempts"."price_micros" > 0),
	CONSTRAINT "image_attempts_artifact_shape" CHECK ((
      ("image_generation_attempts"."artifact_key" IS NULL AND "image_generation_attempts"."artifact_sha256" IS NULL AND "image_generation_attempts"."artifact_bytes" IS NULL AND "image_generation_attempts"."artifact_verified_at" IS NULL) OR
      ("image_generation_attempts"."status" IN ('verified','settled') AND "image_generation_attempts"."artifact_key" IS NOT NULL AND "image_generation_attempts"."artifact_sha256" IS NOT NULL AND "image_generation_attempts"."artifact_bytes" > 0 AND "image_generation_attempts"."artifact_bytes" <= 16777216)
    )),
	CONSTRAINT "image_attempts_state_shape" CHECK ((
      ("image_generation_attempts"."status" IN ('claimed','unknown') AND "image_generation_attempts"."gateway_receipt_id" IS NULL AND "image_generation_attempts"."settled_at" IS NULL) OR
      ("image_generation_attempts"."status" = 'verified' AND "image_generation_attempts"."gateway_receipt_id" IS NOT NULL AND "image_generation_attempts"."settled_at" IS NULL) OR
      ("image_generation_attempts"."status" = 'settled' AND "image_generation_attempts"."gateway_receipt_id" IS NOT NULL AND "image_generation_attempts"."settled_at" IS NOT NULL AND "image_generation_attempts"."artifact_key" IS NOT NULL AND "image_generation_attempts"."artifact_sha256" IS NOT NULL AND "image_generation_attempts"."artifact_bytes" IS NOT NULL AND "image_generation_attempts"."artifact_verified_at" IS NOT NULL)
    ))
);
--> statement-breakpoint
ALTER TABLE "image_generation_attempts" ADD CONSTRAINT "image_generation_attempts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "image_attempts_owner_status_idx" ON "image_generation_attempts" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "image_attempts_run_idx" ON "image_generation_attempts" USING btree ("workflow_run_id","message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "image_attempts_gateway_receipt_unique" ON "image_generation_attempts" USING btree ("gateway_receipt_id");