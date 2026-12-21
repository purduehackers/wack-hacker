import type { RenderEmbed } from "@repo/shared/wire";

import type { Profile } from "./site.ts";

/**
 * A builder's Commit Overflow card as a Discord embed: project, badge
 * progress, streaks, a one-line activity graph and their latest update. The
 * green is the site's, so the card reads as part of commit.purduehackers.com.
 */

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

export function projectEmbed(input: EmbedInput, avatarUrl?: string): RenderEmbed {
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
  };
}

/** Discord's CDN avatar, or the default one Discord picks for an account without one. */
export function avatarUrl(user: { readonly id: string; readonly avatar: string | null }) {
  if (!user.avatar) {
    return `https://cdn.discordapp.com/embed/avatars/${(BigInt(user.id) >> 22n) % 6n}.png`;
  }
  return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=256`;
}
