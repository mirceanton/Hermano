-- Hermes profiles become A2A agents. Existing profiles, and the Settings-page
-- Hermes URL and key, are discarded rather than migrated: every rule drops its
-- agent so it uses the default one. Delegation history is untouched (past
-- delegations keep the profile name frozen in their rule snapshot).
UPDATE `delegation_rules` SET `profile_id` = NULL;--> statement-breakpoint
UPDATE `delegations` SET `profile_id` = NULL;--> statement-breakpoint
DELETE FROM `hermes_profiles`;--> statement-breakpoint
ALTER TABLE `hermes_profiles` RENAME TO `agents`;--> statement-breakpoint
ALTER TABLE `agents` DROP COLUMN `url`;--> statement-breakpoint
ALTER TABLE `agents` DROP COLUMN `api_key`;--> statement-breakpoint
ALTER TABLE `agents` ADD `card_url` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `auth_type` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `bearer_token` text;--> statement-breakpoint
ALTER TABLE `agents` ADD `headers` text;--> statement-breakpoint
ALTER TABLE `agents` ADD `is_default` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `is_env` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `agents_default_unique` ON `agents` (`is_default`) WHERE `is_default` = 1;--> statement-breakpoint
ALTER TABLE `delegation_rules` RENAME COLUMN `profile_id` TO `agent_id`;--> statement-breakpoint
ALTER TABLE `delegations` RENAME COLUMN `profile_id` TO `agent_id`;--> statement-breakpoint
ALTER TABLE `settings` DROP COLUMN `hermes_agent_url`;--> statement-breakpoint
ALTER TABLE `settings` DROP COLUMN `hermes_agent_api_key`;--> statement-breakpoint
ALTER TABLE `settings` RENAME COLUMN `hermes_dispatch_timeout_ms` TO `dispatch_timeout_ms`;--> statement-breakpoint
ALTER TABLE `settings` RENAME COLUMN `hermes_poll_interval_ms` TO `poll_interval_ms`;
