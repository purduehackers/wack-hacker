/**
 * A builder's Commit Overflow card, shared by the `/commit-overflow view`
 * command and the agent's Commit Overflow specialist so both show the same
 * thing.
 *
 * `profileSchema` is the site's `profile` read from `/api/discord`.
 * `projectEmbed` turns it into the same public profile embed as last year:
 * the member's name, total commits, commit days, and current and longest
 * streaks.
 */

import { z } from "zod";

import type { RenderEmbed } from "./wire.ts";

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

const dateName = (day: string) =>
  new Date(day + "T12:00:00Z").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function seasonDay(input: Pick<Profile, "today" | "start" | "end" | "activity">) {
  if (input.today < input.start) return `Starts ${dateName(input.start)}`;
  if (input.today > input.end) return "Season over";
  const index = input.activity.findIndex((a) => a.day === input.today);
  return `Day ${index + 1} of ${input.activity.length}`;
}

export function projectEmbed(input: EmbedInput, author?: CardAuthor) {
  const streak = `${plural(input.stats.current, "day")}${input.stats.current >= 3 ? " 🔥" : ""}`;
  return {
    color: GREEN,
    ...(author === undefined
      ? {}
      : {
          author: {
            name: author.name,
            ...(author.iconUrl === undefined ? {} : { icon_url: author.iconUrl }),
          },
        }),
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
  } satisfies RenderEmbed;
}

/** Discord's CDN avatar, or the default one Discord picks for an account without one. */
export function avatarUrl(user: { readonly id: string; readonly avatar: string | null }) {
  if (!user.avatar) {
    return `https://cdn.discordapp.com/embed/avatars/${(BigInt(user.id) >> 22n) % 6n}.png`;
  }
  return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=256`;
}
