-- Per-rule overrides of the global dispatch and awaiting-input timeouts; null = use the global value.
ALTER TABLE `delegation_rules` ADD `dispatch_timeout_ms` integer;--> statement-breakpoint
ALTER TABLE `delegation_rules` ADD `awaiting_input_timeout_ms` integer;
