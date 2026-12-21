-- Each delegation's conversation with the agent, stored as it is polled so the
-- chat view outlives the agent's task and the alert.
CREATE TABLE `delegation_entries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`delegation_id` integer NOT NULL,
	`key` text NOT NULL,
	`kind` text NOT NULL,
	`role` text NOT NULL,
	`author` text,
	`parts` text NOT NULL,
	`at` integer NOT NULL,
	FOREIGN KEY (`delegation_id`) REFERENCES `delegations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delegation_entries_delegation_key_idx` ON `delegation_entries` (`delegation_id`,`key`);
