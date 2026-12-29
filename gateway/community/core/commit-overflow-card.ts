/**
 * @fileoverview Build the Commit Overflow profile card for Discord.
 * Validate the profile from `/api/discord` and show the member's commit
 * count, active days and streaks.
 */

import type { APIEmbed } from "discord.js";
import { z } from "zod";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const stats = z.object({ total: z.int(), longest: z.int(), current: z.int() });

export const profileSchema = z.object({
  season: z.string(),
  handle: z.string(),
  displayName: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  url: z.string().nullable(),
  thread: z.string(),
  page: z.url(),
  threadUrl: z.url(),
  avatar: z.url(),
  cover: z.string().nullable(),
  coverDithered: z.boolean(),
  created: z.number(),
  start: day,
  end: day,
  today: day,
  activity: z.array(z.object({ day, updates: z.int().min(0) })),
  stats,
  updates: z.int().min(0),
  goal: z.int().positive(),
  recent: z.array(
    z.object({
      message: z.string(),
      day,
      posted: z.number(),
      content: z.string(),
      link: z.url(),
      attachments: z.int().min(0),
      image: z.string().nullable(),
    }),
  ),
});
export type Profile = z.output<typeof profileSchema>;

/** Last year's card green. */
const GREEN = 0x00ff00;

export type EmbedInput = Pick<Profile, "season" | "stats" | "updates">;

export type CardAuthor = {
  readonly name: string;
  readonly iconUrl?: string;
};

interface CardAttribution {
  author?: { name: string; icon_url?: string };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Keep the same public profile fields for the slash command and the agent. */
export function projectEmbed(input: EmbedInput, author?: CardAuthor) {
  const streak = `${plural(input.stats.current, "day")}${input.stats.current >= 3 ? " 🔥" : ""}`;
  const attribution: CardAttribution = {};
  if (author !== undefined) {
    attribution.author = { name: author.name };
    if (author.iconUrl !== undefined) attribution.author.icon_url = author.iconUrl;
  }
  return {
    color: GREEN,
    ...attribution,
    title: "Commit Overflow Profile",
    fields: [
      { name: "Total Commits", value: String(input.updates), inline: true },
      { name: "Commit Days", value: String(input.stats.total), inline: true },
      { name: "\u200b", value: "\u200b", inline: true },
      { name: "Current Streak", value: streak, inline: true },
      { name: "Longest Streak", value: plural(input.stats.longest, "day"), inline: true },
      { name: "\u200b", value: "\u200b", inline: true },
    ],
    footer: { text: `🟩 Commit Overflow ${input.season}` },
    timestamp: new Date().toISOString(),
  } satisfies APIEmbed;
}
