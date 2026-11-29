CREATE TABLE `calendar_state` (
	`todo_id` integer PRIMARY KEY NOT NULL,
	`op` text NOT NULL,
	`state` text NOT NULL,
	`error` text,
	`requested_at` integer
);
