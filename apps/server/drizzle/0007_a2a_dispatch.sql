-- Hermes-specific settings that A2A dispatch no longer uses: the system-prompt
-- override (Hermano sends no instructions) and shared-connection /p/{name} routing.
ALTER TABLE `settings` DROP COLUMN `custom_system_prompt`;--> statement-breakpoint
ALTER TABLE `hermes_profiles` DROP COLUMN `use_shared_connection`;
