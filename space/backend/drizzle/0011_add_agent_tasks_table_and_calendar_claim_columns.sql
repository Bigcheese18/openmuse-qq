CREATE TABLE `agent_tasks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`task_id` text,
	`agent_id` text,
	`todo_id` integer,
	`todo_ids` text,
	`op` text,
	`token` text,
	`expects_action` text,
	`label` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`last_poll_at` integer,
	`detail` text
);
--> statement-breakpoint
ALTER TABLE `calendar_state` ADD COLUMN `claimed_at` integer;
--> statement-breakpoint
ALTER TABLE `calendar_state` ADD COLUMN `claimed_by` text;
