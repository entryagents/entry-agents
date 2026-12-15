CREATE TABLE "automation_memory" (
	"id" text PRIMARY KEY NOT NULL,
	"automation_id" text NOT NULL,
	"key" text NOT NULL,
	"value_json" jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"automation_id" text NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text,
	"chat_id" text,
	"workflow_run_id" text,
	"trigger_type" text DEFAULT 'scheduled' NOT NULL,
	"execution_mode" text DEFAULT 'sandbox_free' NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"summary" text,
	"error_message" text,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"started_at" timestamp,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automations" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"prompt" text NOT NULL,
	"schedule_type" text NOT NULL,
	"schedule_config" jsonb NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"execution_mode" text DEFAULT 'sandbox_free' NOT NULL,
	"repo_owner" text,
	"repo_name" text,
	"repo_branch" text,
	"model_id" text,
	"reasoning_effort" text,
	"max_spend_cents_per_run" integer,
	"notify_email_on" text DEFAULT 'always' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"scheduler_run_id" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"last_run_at" timestamp,
	"last_run_status" text,
	"next_run_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pr_review_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"config_id" text,
	"user_id" text NOT NULL,
	"repo_owner" text NOT NULL,
	"repo_name" text NOT NULL,
	"pr_number" integer NOT NULL,
	"pr_title" text,
	"pr_url" text,
	"head_sha" text NOT NULL,
	"head_branch" text,
	"base_branch" text,
	"trigger_type" text DEFAULT 'pr_opened' NOT NULL,
	"session_id" text,
	"chat_id" text,
	"workflow_run_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"verdict" text,
	"summary" text,
	"findings_count" integer DEFAULT 0 NOT NULL,
	"findings" jsonb,
	"github_review_id" text,
	"github_comment_url" text,
	"fix_triggered_at" timestamp,
	"error_message" text,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"duration_ms" integer,
	"started_at" timestamp,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repo_review_configs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"repo_owner" text NOT NULL,
	"repo_name" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"auto_review_drafts" boolean DEFAULT false NOT NULL,
	"trigger_on_mention" boolean DEFAULT true NOT NULL,
	"run_sandbox_checks" boolean DEFAULT false NOT NULL,
	"model_id" text,
	"custom_rules" text,
	"ignore_patterns" jsonb,
	"notify_email" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "kind" text DEFAULT 'interactive' NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "read_only_github" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "automation_memory" ADD CONSTRAINT "automation_memory_automation_id_automations_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_automation_id_automations_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pr_review_runs" ADD CONSTRAINT "pr_review_runs_config_id_repo_review_configs_id_fk" FOREIGN KEY ("config_id") REFERENCES "public"."repo_review_configs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pr_review_runs" ADD CONSTRAINT "pr_review_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pr_review_runs" ADD CONSTRAINT "pr_review_runs_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pr_review_runs" ADD CONSTRAINT "pr_review_runs_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_review_configs" ADD CONSTRAINT "repo_review_configs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "automation_memory_auto_key_uidx" ON "automation_memory" USING btree ("automation_id","key");--> statement-breakpoint
CREATE INDEX "automation_runs_automation_created_idx" ON "automation_runs" USING btree ("automation_id","created_at");--> statement-breakpoint
CREATE INDEX "automation_runs_user_created_idx" ON "automation_runs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "automation_runs_chat_id_idx" ON "automation_runs" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "automations_user_id_idx" ON "automations" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "automations_status_next_run_idx" ON "automations" USING btree ("status","next_run_at");--> statement-breakpoint
CREATE INDEX "pr_review_runs_repo_pr_created_idx" ON "pr_review_runs" USING btree ("repo_owner","repo_name","pr_number","created_at");--> statement-breakpoint
CREATE INDEX "pr_review_runs_user_created_idx" ON "pr_review_runs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "pr_review_runs_chat_id_idx" ON "pr_review_runs" USING btree ("chat_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repo_review_configs_user_repo_uidx" ON "repo_review_configs" USING btree ("user_id","repo_owner","repo_name");--> statement-breakpoint
CREATE INDEX "repo_review_configs_repo_enabled_idx" ON "repo_review_configs" USING btree ("repo_owner","repo_name","enabled");--> statement-breakpoint
CREATE INDEX "sessions_user_kind_idx" ON "sessions" USING btree ("user_id","kind");