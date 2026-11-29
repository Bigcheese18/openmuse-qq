CREATE TABLE `deleted_todos` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`title` text NOT NULL,
	`due_date` text,
	`group_name` text DEFAULT '' NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `listener_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`status_json` text,
	`groups_json` text,
	`pending_watch` text,
	`host` text,
	`updated_at` integer
);
--> statement-breakpoint
CREATE TABLE `sync_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`text` text NOT NULL,
	`internal` integer DEFAULT 0 NOT NULL
);
