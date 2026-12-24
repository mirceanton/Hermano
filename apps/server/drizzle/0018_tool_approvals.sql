-- A person's decision on a tool call, kept with the call: when it was asked for, what was decided, why, by whom and when.
ALTER TABLE `agent_run_tool_calls` ADD `approval_requested_at` integer;--> statement-breakpoint
ALTER TABLE `agent_run_tool_calls` ADD `decision` text;--> statement-breakpoint
ALTER TABLE `agent_run_tool_calls` ADD `decision_reason` text;--> statement-breakpoint
ALTER TABLE `agent_run_tool_calls` ADD `decided_by` text;--> statement-breakpoint
ALTER TABLE `agent_run_tool_calls` ADD `decided_at` integer;
