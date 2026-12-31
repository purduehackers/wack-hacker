/** @fileoverview Rank public project and introduction posts. Share just one Discord page per room for each burst of joins. */

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@wack/discord/constants.ts";
import { publishedNight } from "@wack/events/event-feed.ts";
import { Result } from "better-result";
import { ChannelType, type Client, escapeMarkdown, MessageType } from "discord.js";

import { day, type Profile, type Session } from "./store.ts";

const { SHIP, INTRODUCTIONS } = DISCORD_IDS.channels;
export const introductions = `https://discord.com/channels/${DISCORD_GUILD_ID}/${INTRODUCTIONS}`;
const topics = {
  software:
    /\b(?:software|code|web|app|api|linux|compiler|rust|python|typescript|programming|javascript|ai)\b/iu,
  hardware:
    /\b(?:hardware|pcb|solder|electronics|circuits?|arduino|robots?|robotics|firmware|3d print\w*|esp32|fpga)\b/iu,
  design:
    /\b(?:design\w*|art|illustrat\w*|figma|animation|fonts?|drawing|photography|graphics)\b/iu,
  games: /\b(?:games?|godot|unity|unreal|playtest|gamedev)\b/iu,
  music: /\b(?:music|synth\w*|audio|songs?|midi|sound|guitar|beats?)\b/iu,
  exploring: /\S/u,
};

export interface Post {
  id: string;
  author: string;
  username: string;
  at: number;
  url: string;
  text: string;
  media?: boolean;
  replies: number;
}

function rank(page: Post[], state: Pick<Session, "member" | "topics">, now: number, peer = false) {
  const candidates = page.filter(
    (p) =>
      p.author !== state.member &&
      p.at <= now &&
      now - p.at < 30 * day &&
      (p.text.length >= 20 || (!peer && p.media)),
  );
  function score(post: Post) {
    const matches = state.topics.filter((key) => topics[key].test(post.text)).length;
    return matches * 5 + Number(peer && !post.replies) * 2 + (post.at - now) / (30 * day);
  }
  return candidates.toSorted((left, right) => score(right) - score(left));
}

/** Exclude the member’s own posts and give unanswered introductions a boost. */
export function select(
  page: Post[],
  state: Pick<Session, "member" | "topics">,
  now: number,
  peer = false,
) {
  return rank(page, state, now, peer)[0];
}

/** Share concurrent reads and let a failed fetch retry on the next request. */
export function recentPosts(load: (room: string) => Promise<Post[]>) {
  const cache = new Map<string, { at: number; read: Promise<Post[]> }>();
  return async (room: string, now: number) => {
    const hit = cache.get(room);
    if (hit && now - hit.at < 300_000) return hit.read;
    const read = Result.tryPromise(() => load(room)).then((result) => {
      if (Result.isOk(result) && result.value?.length) return result.value;
      cache.delete(room);
      return [];
    });
    cache.set(room, { at: now, read });
    return read;
  };
}

/** Only recommend top-level posts that everyone in the guild can read. */
export function publicPosts(client: Client<true>) {
  return recentPosts(async (id) => {
    const source = await Result.tryPromise(() => client.channels.fetch(id, { force: true }));
    if (Result.isError(source)) return [];
    const room = source.value;
    if (
      room?.type !== ChannelType.GuildText ||
      room.nsfw ||
      room.guildId !== DISCORD_GUILD_ID ||
      !room.permissionsFor(room.guild.roles.everyone).has(["ViewChannel", "ReadMessageHistory"])
    )
      return [];
    const fetched = await Result.tryPromise(() =>
      room.messages.fetch({ limit: 100, cache: false }),
    );
    if (Result.isError(fetched)) return [];
    const page = fetched.value;
    return page
      .filter(
        (m) =>
          m.type === MessageType.Default &&
          !m.author.bot &&
          !m.webhookId &&
          !m.system &&
          !m.poll &&
          !m.activity &&
          !m.messageSnapshots.size,
      )
      .map((m) => ({
        id: m.id,
        url: m.url,
        author: m.author.id,
        username: m.author.username,
        at: m.createdTimestamp,
        replies: m.thread?.messageCount ?? 0,
        text: m.cleanContent.trim(),
        media: m.attachments.size > 0 || m.embeds.length > 0,
      }));
  });
}

export type ReadPosts = ReturnType<typeof recentPosts>;
/** Prefer a recent introduction and fall back to a project discussion. */
export async function peerFor(state: Session, read: ReadPosts, now: number) {
  const person = select(await read(INTRODUCTIONS, now), state, now, true);
  if (person) return { post: person, label: "meet someone in #introductions" };
  const ship = select(await read(SHIP, now), state, now);
  return ship && { post: ship, label: "ask the maker in #ship" };
}

function backup(profile: Profile) {
  if (profile.topics.includes("design"))
    return "someone made a whole run of mirrored acrylic badges for hack night!! [see how they made them](https://blog.purduehackers.com/posts/the-best-badge)";
  if (profile.topics.includes("hardware"))
    return "it took about ten people a year and a half to make the light-up hack night sign!! [see what’s inside](https://blog.purduehackers.com/posts/sign)";
  return "someone here built a paper passport that opens a real door!! [see how it works](https://blog.purduehackers.com/posts/papers-please)";
}

/** Only advertise a confirmed date from the published Hack Night feed. */
export async function nextNight(now: number) {
  const event = await publishedNight(new Date(now), AbortSignal.timeout(4500));
  if (Result.isError(event))
    return "[check the calendar for the next hack night](https://events.purduehackers.com)";
  return `[next hack night](${event.value.source}) is <t:${Math.floor(Date.parse(event.value.start) / 1000)}:F>!!`;
}

/** Keep quoted Discord text short and remove formatting and mentions. */
export function excerpt(post: Post) {
  return (
    post.text
      .replace(/https?:\/\/\S+/gu, "")
      .replace(/\s+/gu, " ")
      .replace(/[@_*~<>`[\]\\|]/gu, "")
      .slice(0, 170)
      .trim() + (post.text.length > 170 ? "…" : "")
  );
}

/** Show a real build even if Discord has no recent projects. */
export async function projectFor(state: Session, read: ReadPosts, now: number, after?: string) {
  const ranked = rank(await read(SHIP, now), state, now);
  const post = ranked[ranked.findIndex((item) => item.id === after) + 1] ?? ranked[0];
  const work = post
    ? `[@${escapeMarkdown(post.username)} shared this in #ship](${post.url}). you can ask them how they made it right there.`
    : backup(state);
  const extra = state.goal === "night" && !after ? "\n\n" + (await nextNight(now)) : "";
  return { text: work + extra, post, more: ranked.length > 1 };
}
