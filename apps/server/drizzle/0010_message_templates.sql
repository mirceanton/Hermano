-- Delegation messages are rendered from a template: a default one edited on
-- the Settings page (null = the built-in template) that each rule can override.
ALTER TABLE `settings` ADD `message_template` text;--> statement-breakpoint
ALTER TABLE `delegation_rules` ADD `message_template` text;
