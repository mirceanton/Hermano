-- A delegation waiting for a human reply: when it started waiting, and how long
-- it has waited in total (the dispatch timeout doesn't count that time). The
-- awaiting-input timeout is editable on the Settings page.
ALTER TABLE `delegations` ADD `awaiting_since` integer;--> statement-breakpoint
ALTER TABLE `delegations` ADD `dispatch_paused_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `settings` ADD `awaiting_input_timeout_ms` integer;
