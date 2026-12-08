CREATE TABLE `permission_request_events` (
	`event_id` integer PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`tool_call` text NOT NULL,
	`options` text NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `permission_request_events_request_id_idx` ON `permission_request_events` (`request_id`);--> statement-breakpoint
CREATE TABLE `permission_resolved_events` (
	`event_id` integer PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`outcome` text NOT NULL,
	`option_id` text,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `permission_resolved_events_request_id_idx` ON `permission_resolved_events` (`request_id`);--> statement-breakpoint
ALTER TABLE `sessions` ADD `permission_mode` text DEFAULT 'auto-approve' NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `mode` text;