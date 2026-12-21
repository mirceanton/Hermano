-- Agents report outcomes over MCP: each delegation gets an unguessable token
-- (existing delegations stay without one, so nothing can report against them),
-- the report's optional sections are stored, and the MCP server's bearer token
-- becomes settable from the Settings page.
ALTER TABLE `delegations` ADD `delegation_token` text;--> statement-breakpoint
ALTER TABLE `delegations` ADD `root_cause` text;--> statement-breakpoint
ALTER TABLE `delegations` ADD `actions_taken` text;--> statement-breakpoint
ALTER TABLE `delegations` ADD `follow_up` text;--> statement-breakpoint
CREATE UNIQUE INDEX `delegations_delegation_token_idx` ON `delegations` (`delegation_token`);--> statement-breakpoint
ALTER TABLE `settings` ADD `mcp_token` text;
