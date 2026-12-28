CREATE TABLE `welcome_milestones` (
	`session` text NOT NULL,
	`milestone` text NOT NULL,
	`at` integer NOT NULL,
	`choices` text,
	PRIMARY KEY(`session`, `milestone`)
);
--> statement-breakpoint
CREATE INDEX `welcome_milestone_at` ON `welcome_milestones` (`milestone`,`at`);--> statement-breakpoint
CREATE TABLE `welcome_turns` (
	`id` text PRIMARY KEY NOT NULL,
	`session` text NOT NULL,
	`at` integer NOT NULL,
	`via` text NOT NULL,
	`input` text NOT NULL,
	`output` text NOT NULL,
	`choices` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `welcome_session_at` ON `welcome_turns` (`session`,`at`);