-- A rule can pick a profile (by name, as profiles live in the config file) instead of an agent.
ALTER TABLE `delegation_rules` ADD `profile` text;--> statement-breakpoint
-- What a run of the built-in agent loop needs to be reconstructed: what was frozen at its start, its messages and its tool calls.
CREATE TABLE `agent_runs` (
	`delegation_id` integer PRIMARY KEY NOT NULL,
	`system_prompt` text NOT NULL,
	`model` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`delegation_id`) REFERENCES `delegations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `agent_run_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`delegation_id` integer NOT NULL,
	`kind` text NOT NULL,
	`message` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`delegation_id`) REFERENCES `agent_runs`(`delegation_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_run_messages_delegation_id_idx` ON `agent_run_messages` (`delegation_id`);--> statement-breakpoint
CREATE TABLE `agent_run_tool_calls` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`message_id` integer NOT NULL,
	`call_id` text NOT NULL,
	`name` text NOT NULL,
	`arguments` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`result` text,
	`started_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`message_id`) REFERENCES `agent_run_messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_run_tool_calls_message_id_idx` ON `agent_run_tool_calls` (`message_id`);
