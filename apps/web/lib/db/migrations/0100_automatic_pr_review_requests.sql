CREATE TABLE "automatic_pr_review_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"scope_key" text NOT NULL,
	"user_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"claim_token" text,
	"hook_token" text,
	"review_run_id" text,
	"reason" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "automatic_pr_review_requests" ADD CONSTRAINT "automatic_pr_review_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automatic_pr_review_requests" ADD CONSTRAINT "automatic_pr_review_requests_review_run_id_pr_review_runs_id_fk" FOREIGN KEY ("review_run_id") REFERENCES "public"."pr_review_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automatic_pr_review_pending_idx" ON "automatic_pr_review_requests" USING btree ("scope_key","state","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "automatic_pr_review_one_launch_idx" ON "automatic_pr_review_requests" USING btree ("scope_key") WHERE "automatic_pr_review_requests"."state" in ('claimed','starting');