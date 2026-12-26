CREATE TABLE "sandbox_admissions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"sequence" bigserial NOT NULL,
	"status" text NOT NULL,
	"requested_vcpus" integer NOT NULL,
	"owner_token" text,
	"machine_name" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sandbox_admissions" ADD CONSTRAINT "sandbox_admissions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_admissions" ADD CONSTRAINT "sandbox_admissions_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_admissions_session_idx" ON "sandbox_admissions" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "sandbox_admissions_user_sequence_idx" ON "sandbox_admissions" USING btree ("user_id","sequence");