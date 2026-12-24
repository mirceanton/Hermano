-- Since when a run of the built-in agent waits for its turn, because the limits on parallel runs are reached; null = it doesn't.
ALTER TABLE `delegations` ADD `queued_since` integer;
