-- Whether a secret was removed from a call's arguments, which must then not be executed as they are stored.
ALTER TABLE `agent_run_tool_calls` ADD `arguments_redacted` integer DEFAULT false NOT NULL;
