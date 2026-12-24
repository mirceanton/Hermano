-- Per-rule overrides of the turn and token limits of the built-in agent's runs; null = use the default.
ALTER TABLE `delegation_rules` ADD `max_turns` integer;--> statement-breakpoint
ALTER TABLE `delegation_rules` ADD `max_tokens` integer;--> statement-breakpoint
-- Whether the LLM gateway left out the usage of some turn, so that the token counts are too low or unknown.
ALTER TABLE `delegations` ADD `tokens_incomplete` integer DEFAULT false NOT NULL;
