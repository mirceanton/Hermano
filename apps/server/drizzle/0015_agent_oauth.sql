-- OAuth2 client-credentials auth for agents (auth_type "oauth"); null for every other auth type.
ALTER TABLE `agents` ADD `oauth_token_url` text;--> statement-breakpoint
ALTER TABLE `agents` ADD `oauth_client_id` text;--> statement-breakpoint
ALTER TABLE `agents` ADD `oauth_client_secret` text;--> statement-breakpoint
ALTER TABLE `agents` ADD `oauth_scope` text;--> statement-breakpoint
ALTER TABLE `agents` ADD `oauth_audience` text;
