-- Yolo mode: auto-approve tool approvals. A rule opts in (and the delegation
-- snapshots that); yolo_by records who turned it on mid-run.
ALTER TABLE `delegation_rules` ADD `yolo` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `delegations` ADD `yolo_by` text;
