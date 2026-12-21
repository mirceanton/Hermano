-- Split the single delegations.status into a lifecycle `state` and a nullable
-- `outcome` (set only once state = 'finished'). Existing history is mapped:
--   completed               -> finished / resolved
--   failed, no run id       -> finished / dispatch_failed
--   failed, with run id     -> finished / failed
--   timed_out, cancelled    -> finished / timed_out, cancelled
--   pending, dispatched     -> finished / cancelled ("abandoned during the move to A2A")
-- Existing summaries are kept, except in-flight rows, which get the abandoned note.
ALTER TABLE `delegations` ADD `state` text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE `delegations` ADD `outcome` text;--> statement-breakpoint
UPDATE `delegations` SET
	`state` = 'finished',
	`outcome` = CASE
		WHEN `status` = 'completed' THEN 'resolved'
		WHEN `status` = 'failed' AND `run_id` IS NULL THEN 'dispatch_failed'
		WHEN `status` = 'failed' THEN 'failed'
		WHEN `status` = 'timed_out' THEN 'timed_out'
		ELSE 'cancelled'
	END,
	`summary` = CASE
		WHEN `status` IN ('pending', 'dispatched') THEN 'abandoned during the move to A2A'
		ELSE `summary`
	END,
	`completed_at` = CASE
		WHEN `status` IN ('pending', 'dispatched') THEN CAST(strftime('%s', 'now') AS integer) * 1000
		ELSE `completed_at`
	END;--> statement-breakpoint
DROP INDEX `delegations_status_idx`;--> statement-breakpoint
ALTER TABLE `delegations` DROP COLUMN `status`;--> statement-breakpoint
CREATE INDEX `delegations_state_idx` ON `delegations` (`state`);
