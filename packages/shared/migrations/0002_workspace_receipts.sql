CREATE TABLE `agent_workspace_operations` (
	`scope` text NOT NULL,
	`generation` text NOT NULL,
	`operation_key` text NOT NULL,
	`owner` text NOT NULL,
	`fingerprint` text NOT NULL,
	`result` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`scope`, `generation`, `operation_key`),
	CONSTRAINT "agent_workspace_operations_key_check" CHECK(length("agent_workspace_operations"."operation_key") = 64 AND length("agent_workspace_operations"."fingerprint") = 64 AND length("agent_workspace_operations"."owner") = 64),
	CONSTRAINT "agent_workspace_operations_result_check" CHECK(length("agent_workspace_operations"."result") <= 3146752)
);
--> statement-breakpoint
-- Fresh installs and the v1 pilot share this layout. Add the receipt
-- counters separately to preserve the pilot's existing files and revisions.
CREATE TABLE IF NOT EXISTS `agent_workspaces` (
	`scope` text PRIMARY KEY NOT NULL,
	`generation` text NOT NULL,
	`revision` integer NOT NULL,
	`commit_id` text NOT NULL,
	`snapshot` text NOT NULL,
	`deleted` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "agent_workspaces_revision_check" CHECK("agent_workspaces"."revision" >= 0),
	CONSTRAINT "agent_workspaces_deleted_check" CHECK("agent_workspaces"."deleted" IN (0, 1)),
	CONSTRAINT "agent_workspaces_snapshot_check" CHECK(length("agent_workspaces"."snapshot") <= 6291456)
);
--> statement-breakpoint
ALTER TABLE `agent_workspaces` ADD COLUMN `receipt_count` integer DEFAULT 0 NOT NULL
	CONSTRAINT "agent_workspaces_receipt_count_check" CHECK("agent_workspaces"."receipt_count" BETWEEN 0 AND 512);
--> statement-breakpoint
ALTER TABLE `agent_workspaces` ADD COLUMN `receipt_bytes` integer DEFAULT 0 NOT NULL
	CONSTRAINT "agent_workspaces_receipt_bytes_check" CHECK("agent_workspaces"."receipt_bytes" BETWEEN 0 AND 16777216);
--> statement-breakpoint
ALTER TABLE `agent_workspaces` ADD COLUMN `terminal` integer DEFAULT 0 NOT NULL
	CONSTRAINT "agent_workspaces_terminal_check" CHECK("agent_workspaces"."terminal" IN (0, 1) AND "agent_workspaces"."terminal" <= "agent_workspaces"."deleted");
--> statement-breakpoint
CREATE INDEX `agent_workspaces_active_idx` ON `agent_workspaces` (`deleted`);
