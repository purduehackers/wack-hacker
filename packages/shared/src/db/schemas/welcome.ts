import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import type { Choices, Milestone } from "../../welcome.ts";

/** A repeated click or gateway replay must not inflate the funnel. */
export const welcomeMilestones = sqliteTable(
  "welcome_milestones",
  {
    session: text("session").notNull(),
    milestone: text("milestone").$type<Milestone>().notNull(),
    at: integer("at").notNull(),
    choices: text("choices", { mode: "json" }).$type<Choices>(),
  },
  (table) => [
    primaryKey({ columns: [table.session, table.milestone] }),
    index("welcome_milestone_at").on(table.milestone, table.at),
  ],
);

/** Separate conversation content from counts so reports never need to load DMs. */
export const welcomeTurns = sqliteTable(
  "welcome_turns",
  {
    id: text("id").primaryKey(),
    session: text("session").notNull(),
    at: integer("at").notNull(),
    via: text("via").notNull(),
    input: text("input").notNull(),
    output: text("output").notNull(),
    choices: text("choices", { mode: "json" }).$type<Choices>().notNull(),
  },
  (table) => [index("welcome_session_at").on(table.session, table.at)],
);
