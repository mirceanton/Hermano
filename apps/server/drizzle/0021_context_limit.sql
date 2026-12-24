-- The size of the model's context window in tokens, frozen with the model when a run starts.
ALTER TABLE `agent_runs` ADD `context_limit` integer DEFAULT 128000 NOT NULL;--> statement-breakpoint
-- By how many tokens the request for a turn was larger than Hermano estimated; null = the gateway didn't say.
ALTER TABLE `agent_run_messages` ADD `underestimated_tokens` integer;
