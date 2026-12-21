/**
 * A builder's Commit Overflow card, shared by the `/commit-overflow view`
 * command and the agent's Commit Overflow specialist so both show the same
 * thing.
 *
 * `profileSchema` is the site's `profile` read from `/api/discord`.
 * `projectEmbed` turns it into a Discord embed: project, badge progress,
 * streaks, a one-line activity graph and the latest update. The green is the
 * site's, so the card reads as part of commit.purduehackers.com.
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

const GREEN = 0x56e878;
/** One character per season day. Eight heights for one to eight-plus updates. */
const BARS = "▁▂▃▄▅▆▇█";

export type EmbedInput = Pick<
  Profile,
  | "season"
  | "handle"
  | "displayName"
  | "title"
  | "description"
  | "page"
  | "start"
  | "end"
  | "today"
  | "activity"
  | "stats"
  | "updates"
  | "goal"
  | "recent"
>;

const excerpt = (text: string, max: number) => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + "…" : flat;
};

/** Member text is escaped so a title or update can't add formatting or masked links. */
const plain = (text: string) => text.replace(/[\\`*_~|>#[\]()-]/gu, (c) => "\\" + c);

const dateName = (day: string) =>
  new Date(day + "T12:00:00Z").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function seasonDay(input: Pick<EmbedInput, "today" | "start" | "end" | "activity">) {
  if (input.today < input.start) return `Starts ${dateName(input.start)}`;
  if (input.today > input.end) return "Season over";
  const index = input.activity.findIndex((a) => a.day === input.today);
  return `Day ${index + 1} of ${input.activity.length}`;
}

/**
 * Missed days are dots and days still to come are blank, so the graph shows
 * how far into the season it is as well as when someone posted.
 */
export function activityGraph(input: Pick<EmbedInput, "today" | "start" | "end" | "activity">) {
  const bars = input.activity
    .map(({ day, updates }) => {
      if (updates > 0) return BARS[Math.min(updates, BARS.length) - 1];
      return day > input.today ? " " : "·";
    })
    .join("");
  const from = dateName(input.start);
  const to = dateName(input.end);
  const gap = Math.max(1, bars.length - from.length - to.length);
  return "```\n" + bars + "\n" + from + " ".repeat(gap) + to + "\n```";
}

export function projectEmbed(input: EmbedInput, avatarUrl?: string) {
  const earned = input.stats.total >= input.goal;
  const name = input.displayName?.trim();
  const byline = name && name.toLowerCase() !== input.handle.toLowerCase() ? `${name} · ` : "";
  const latest = input.recent[0];
  const description = excerpt(input.description, 300);
  return {
    color: GREEN,
    author: { name: `Commit Overflow ${input.season}`, url: new URL(input.page).origin },
    title: excerpt(input.title || input.handle, 256),
    url: input.page,
    ...(description === "" ? {} : { description: plain(description) }),
    ...(avatarUrl === undefined ? {} : { thumbnail: { url: avatarUrl } }),
    fields: [
      {
        name: earned ? "Badge earned" : "Badge",
        value: `${input.stats.total}/${input.goal} days`,
        inline: true,
      },
      {
        name: "Streak",
        value: `${plural(input.stats.current, "day")} · best ${input.stats.longest}`,
        inline: true,
      },
      { name: "Updates", value: String(input.updates), inline: true },
      { name: "Activity", value: activityGraph(input) },
      ...(latest === undefined
        ? []
        : [
            {
              name: "Latest update",
              value: `[${dateName(latest.day)}](${latest.link}) ${plain(excerpt(latest.content, 200)) || "(attachment)"}`,
            },
          ]),
    ],
    footer: { text: `${byline}@${input.handle} · ${seasonDay(input)}` },
    ...(latest === undefined ? {} : { timestamp: new Date(latest.posted).toISOString() }),
  } satisfies RenderEmbed;
}

/** Discord's CDN avatar, or the default one Discord picks for an account without one. */
export function avatarUrl(user: { readonly id: string; readonly avatar: string | null }) {
  if (!user.avatar) {
    return `https://cdn.discordapp.com/embed/avatars/${(BigInt(user.id) >> 22n) % 6n}.png`;
  }
  return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=256`;
}
