-- The names of the profile's MCP servers that the model was last told are unreachable, as a JSON array.
ALTER TABLE `agent_runs` ADD `unreachable_servers` text DEFAULT '[]' NOT NULL;
