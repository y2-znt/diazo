CREATE TABLE "workspace_purges" (
	"user_id" text PRIMARY KEY NOT NULL,
	"subscriptions" jsonb NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "purge_id" text;