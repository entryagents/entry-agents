CREATE TABLE IF NOT EXISTS "review_post_leases" (
	"key" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"owner" text NOT NULL
);
