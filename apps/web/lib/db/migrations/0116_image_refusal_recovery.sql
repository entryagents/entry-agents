ALTER TABLE "image_generation_attempts" DROP CONSTRAINT "image_attempts_state_shape";--> statement-breakpoint
ALTER TABLE "image_generation_attempts" ADD COLUMN "refusal_quote" jsonb;--> statement-breakpoint
ALTER TABLE "image_generation_attempts" ADD CONSTRAINT "image_attempts_state_shape" CHECK ((
      ("image_generation_attempts"."status" IN ('claimed','unknown') AND "image_generation_attempts"."gateway_receipt_id" IS NULL AND "image_generation_attempts"."settled_at" IS NULL) OR
      ("image_generation_attempts"."status" = 'verified' AND "image_generation_attempts"."gateway_receipt_id" IS NOT NULL AND "image_generation_attempts"."settled_at" IS NULL) OR
      ("image_generation_attempts"."status" = 'refused' AND "image_generation_attempts"."gateway_receipt_id" IS NOT NULL AND "image_generation_attempts"."settled_at" IS NOT NULL AND "image_generation_attempts"."refusal_quote" IS NOT NULL AND "image_generation_attempts"."artifact_key" IS NULL) OR
      ("image_generation_attempts"."status" = 'settled' AND "image_generation_attempts"."gateway_receipt_id" IS NOT NULL AND "image_generation_attempts"."settled_at" IS NOT NULL AND "image_generation_attempts"."artifact_key" IS NOT NULL AND "image_generation_attempts"."artifact_sha256" IS NOT NULL AND "image_generation_attempts"."artifact_bytes" IS NOT NULL AND "image_generation_attempts"."artifact_verified_at" IS NOT NULL)
    ));