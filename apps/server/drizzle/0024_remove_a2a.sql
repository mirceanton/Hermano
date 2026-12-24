-- Delegating to A2A agents is gone: only the profiles of the config file remain. No table is
-- rebuilt here: dropping one that others reference deletes its rows first, which would take
-- their delegations and conversations along.
--
-- Hermano can no longer follow the tasks that A2A agents were still working on. A delegation
-- to one has no profile in its rule snapshot. As ever, an outcome that an agent already reported stands.
UPDATE `delegations` SET
	`summary` = CASE WHEN `outcome` IS NULL THEN 'cancelled by the upgrade of Hermano, which no longer supports A2A agents; its agent may still be working on it' ELSE `summary` END,
	`outcome` = coalesce(`outcome`, 'cancelled'),
	`state` = 'finished',
	`awaiting_since` = NULL,
	`completed_at` = CAST(unixepoch('subsec') * 1000 AS integer)
WHERE `state` IN ('pending', 'running', 'awaiting_input') AND json_extract(`rule_snapshot`, '$.profile') IS NULL;--> statement-breakpoint
DROP INDEX `delegations_delegation_token_idx`;--> statement-breakpoint
ALTER TABLE `delegations` DROP COLUMN `delegation_token`;--> statement-breakpoint
-- Nothing looks a delegation up by its task ID anymore, which is only kept as history.
DROP INDEX `delegations_run_id_idx`;--> statement-breakpoint
-- Past delegations keep the name of their agent in the rule snapshot, and a rule without a profile uses the default one.
ALTER TABLE `delegations` DROP COLUMN `agent_id`;--> statement-breakpoint
ALTER TABLE `delegation_rules` DROP COLUMN `agent_id`;--> statement-breakpoint
DROP TABLE `agents`;--> statement-breakpoint
ALTER TABLE `settings` DROP COLUMN `poll_interval_ms`;--> statement-breakpoint
ALTER TABLE `settings` DROP COLUMN `mcp_token`;--> statement-breakpoint
-- Has the credentials deleted above erased from the database file too, see src/db/migrate.ts.
PRAGMA user_version = 1;
