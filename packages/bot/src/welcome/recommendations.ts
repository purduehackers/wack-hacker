/** @fileoverview Resolve current public project posts and published Hack Nights when someone asks. */

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { isOptedOut } from "@repo/shared/privacy";
import type { RedisClient } from "@repo/shared/redis";
import { sliceText } from "@repo/shared/text";
import type { Choices } from "@repo/shared/welcome";
import { Result } from "better-result";
import {
  escapeMarkdown,
  PermissionFlagsBits,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
} from "discord.js";

import type { CmsClient, CmsSyncEvent } from "../integrations/cms.ts";
import { websiteEvent } from "../schedules/website-event-sync.ts";
import { postTextWithoutUrls } from "../utils/post-content.ts";
import { shipPostIssue } from "../utils/ship-post.ts";
import { topicNames, type Step, type Suggestion } from "./cards.ts";

const topics = {
  software:
    /\b(apps?|websites?|software|code|coding|api|programming|compiler|github|llm|linux|ai|cli|library|browser|web|backend|frontend|python|javascript|typescript|rust)\b/iu,
  hardware:
    /\b(robot(?:s|ics)?|pcbs?|electronics?|hardware|solder\w*|arduino|esp32|cad|sensors?|3d.print\w*|gps|drones?|motors?|circuits?|keyboards?|firmware|microcontrollers?|raspberry pi|embedded systems)\b/iu,
  design:
    /\b(art|artist|design\w*|drew|draw\w*|sketch\w*|paint\w*|animat\w*|fonts?|posters?|illustrat\w*|video|film|ui|ux|figma|typography|blender|photography)\b/iu,
  music:
    /\b(songs?|music\w*|audio|synth\w*|albums?|beats?|guitar|midi|piano|ableton|violin|drums)\b/iu,
  games: /\b(games?|gamedev|gaming|unity|godot|platformer|unreal|arcade|8-bit|videogames?)\b/iu,
};
const ships = `https://discord.com/channels/${DISCORD_GUILD_ID}/${DISCORD_IDS.channels.SHIP}`;
const MAX_AGE = 90 * 24 * 60 * 60 * 1000;

interface Ship {
  id: string;
  author: { id: string; bot: boolean; username?: string };
  content: string;
  createdTimestamp: number;
  hasThread: boolean;
  attachments: { size: number };
}

/** Rank by interest overlap, invitations to participate, then recency. */
export function rankShips<T extends Ship>(
  candidates: readonly T[],
  fields: Choices["interests"],
  now: number,
) {
  const browsing = !fields.length || fields.includes("exploring");
  return candidates
    .flatMap((post) => {
      if (post.author.bot || !post.hasThread || now - post.createdTimestamp > MAX_AGE) return [];
      if (!post.attachments.size && !/https?:\/\//iu.test(post.content)) return [];
      if (shipPostIssue(post.content)) return [];
      const text = postTextWithoutUrls(
        post.content.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/giu, "$1"),
      )
        .replace(/<[^>]*>|@\S+|\S+\.\w{2,}\/\S*/gu, " ")
        .replace(/\s+/gu, " ")
        .trim();
      // Show curious newcomers projects that span different kinds of making.
      const score = browsing
        ? Math.min(2, Object.values(topics).filter((pattern) => pattern.test(text)).length)
        : fields.filter((topic) => topic !== "exploring" && topics[topic].test(text)).length;
      if (text.length < 20 || (!score && !browsing)) return [];
      const excerpt = text.length > 160 ? sliceText(text, 157) + "…" : text;
      const inviting =
        /\b(join me|join us|looking for (help|people|collaborators)|try it|feedback welcome)\b/iu.test(
          text,
        );
      return [{ post, score, inviting, excerpt: escapeMarkdown(excerpt.toLowerCase()) }];
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.inviting) - Number(a.inviting) ||
        b.post.createdTimestamp - a.post.createdTimestamp,
    );
}

type OptOut = Pick<RedisClient, "sismember">;

const SNAPSHOT_MS = 5 * 60 * 1000;
const snapshots = new Map<string, { expires: number; posts: Promise<Message[]> }>();

async function snapshot(channel: GuildTextBasedChannel) {
  const result = await Result.tryPromise({
    try: async () => channel.messages.fetch({ limit: 100, cache: false }),
    catch: (cause) => new Transient({ operation: "welcome.posts", detail: messageOf(cause) }),
  });
  if (Result.isOk(result)) return [...result.value.values()];
  snapshots.delete(channel.id);
  return [];
}

/** Share one fetch per channel across members so a wave of joins cannot exhaust rate limits. */
function recentPosts(channel: GuildTextBasedChannel) {
  const now = Date.now();
  const cached = snapshots.get(channel.id);
  if (cached && cached.expires > now) return cached.posts;
  const loaded = snapshot(channel);
  snapshots.set(channel.id, { expires: now + SNAPSHOT_MS, posts: loaded });
  return loaded;
}

async function visiblePosts(member: GuildMember, channelId: string) {
  const channel = member.guild.channels.cache.get(channelId);
  if (
    !channel?.isTextBased() ||
    !channel
      .permissionsFor(member)
      .has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])
  )
    return [];
  const recent = await recentPosts(channel);
  return recent.filter(
    (post) => !post.system && !post.webhookId && !post.author.bot && post.author.id !== member.id,
  );
}

async function available<T extends { author: { id: string } }>(posts: T[], redis: OptOut) {
  const candidates = posts.slice(0, 6);
  const hidden = await Promise.all(candidates.map(({ author }) => isOptedOut(redis, author.id)));
  return candidates.find((_, index) => !hidden[index]);
}

/** A real project with a stable write-up is better than an empty channel link during a break. */
export function evergreen(profile: Choices) {
  if (profile.interests.includes("design"))
    return "one hack night, people made a whole run of badges out of yellow mirrored acrylic!! [see the design and how they made it](https://blog.purduehackers.com/posts/the-best-badge)";
  if (profile.interests.includes("hardware"))
    return "it took about ten people a year and a half to build our light-up hack night sign!! [see what’s behind the lights](https://blog.purduehackers.com/posts/sign)";
  return "someone here made a paper passport that opens a real door!! it took an app, an nfc sticker and a door opener to make it work :) [see how it came together](https://blog.purduehackers.com/posts/papers-please)";
}

async function matchedProject(member: GuildMember, profile: Choices, redis: OptOut) {
  const candidates = await visiblePosts(member, DISCORD_IDS.channels.SHIP);
  const ranked = rankShips(candidates, profile.interests, Date.now());
  const post = await available(
    ranked.map(({ post: item }) => item),
    redis,
  );
  return ranked.find((entry) => entry.post === post);
}

async function project(member: GuildMember, profile: Choices, redis: OptOut): Promise<Suggestion> {
  const match = await matchedProject(member, profile, redis);
  if (!match) return { text: evergreen(profile) };
  const { post } = match;
  const image = post.attachments.find(
    (file) => !file.spoiler && /^image\/(?:png|jpeg|webp)$/u.test(file.contentType ?? ""),
  );
  const name = escapeMarkdown(post.author.username.toLowerCase());
  const topic = topicNames(profile);
  const lead = topic
    ? `if you’re into ${topic}, check out what ${name} shared!!`
    : `check out what ${name} shared!!`;
  return { text: `${lead} [in #ship](${ships}/${post.id})\n> ${match.excerpt}`, image: image?.url };
}

interface Intro {
  content: string;
  createdTimestamp: number;
  hasThread: boolean;
}

/** Prefer a recent introduction about the same subject that has no thread yet. */
export function rankIntroductions<T extends Intro>(
  candidates: T[],
  fields: Choices["interests"],
  now: number,
) {
  return candidates
    .flatMap((post) => {
      if (now - post.createdTimestamp > 30 * 86_400_000 || post.content.trim().length < 20)
        return [];
      const overlap = fields.filter(
        (topic) => topic !== "exploring" && topics[topic].test(post.content),
      );
      if (!overlap.length && !fields.includes("exploring")) return [];
      return [{ post, score: overlap.length }];
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(a.post.hasThread) - Number(b.post.hasThread) ||
        b.post.createdTimestamp - a.post.createdTimestamp,
    )
    .map((entry) => entry.post);
}

async function peer(member: GuildMember, profile: Choices, redis: OptOut): Promise<Suggestion> {
  const introductions = await visiblePosts(member, DISCORD_IDS.channels.INTRODUCTIONS);
  const ranked = rankIntroductions(
    introductions.filter((post) => !post.reference),
    profile.interests,
    Date.now(),
  );
  const post = await available(ranked, redis);
  if (!post) {
    const match = await matchedProject(member, profile, redis);
    if (!match) return {};
    const maker = escapeMarkdown(match.post.author.username.toLowerCase());
    const prompt = match.inviting
      ? "they invited people to get involved!! ask how you can jump in :)"
      : "ask them how they got the first version working :)";
    return {
      text: `saw your intro!! here’s a project you can talk to ${maker} about in #ship\n> ${match.excerpt}\n\n${prompt}`,
      peer: {
        id: match.post.id,
        url: `https://discord.com/channels/${DISCORD_GUILD_ID}/${match.post.id}`,
        project: true,
      },
    };
  }
  const name = escapeMarkdown(post.author.username.toLowerCase());
  return {
    text: `saw your intro!! ${name} recently introduced themselves too. pick one thing in their post you’d like to know more about and ask them in a thread :)`,
    peer: { id: post.id, url: post.url },
  };
}

/** Use the event sync's publication checks and canonical RSVP page. */
export function nextHackNight(calendar: readonly CmsSyncEvent[], now: Date) {
  const eligible = calendar.flatMap((event) => {
    if (
      event.eventType?.toLowerCase() !== "hack-night" &&
      !/^hack night\b/iu.test(event.name ?? "")
    )
      return [];
    const published = websiteEvent(event, now);
    if (Result.isError(published) || published.value.sourceUrl.length > 250) return [];
    return [
      {
        timestamp: Math.floor(Date.parse(event.start ?? "") / 1000),
        location: event.location_name?.trim(),
        url: published.value.sourceUrl,
      },
    ];
  });
  const next = eligible.sort((a, b) => a.timestamp - b.timestamp)[0];
  if (!next)
    return "you can find upcoming dates on [our calendar](https://events.purduehackers.com)!!";
  const where = next.location
    ? ` at ${escapeMarkdown(sliceText(next.location.toLowerCase(), 100))}`
    : "";
  return `the next hack night is <t:${next.timestamp}:F>${where}!! [rsvp here](${next.url})`;
}

async function calendarLink(cms: Pick<CmsClient, "listUpcomingEvents">) {
  const now = new Date();
  const result = await Result.tryPromise(() => cms.listUpcomingEvents(now));
  return nextHackNight(Result.isOk(result) ? result.value.unwrapOr([]) : [], now);
}

/** Fetch only what the current step needs. The member can advance even if a source is down. */
export async function recommend(
  profile: Choices,
  step: Step,
  lookup: () => Promise<GuildMember | undefined>,
  redis: OptOut,
  cms: Pick<CmsClient, "listUpcomingEvents">,
): Promise<Suggestion> {
  if (step === "connected") return { text: await calendarLink(cms) };
  if (step === "interests" && profile.goal === "night")
    return {
      text: "every friday during the semester we turn a room on campus into a pop-up makerspace!! bring a project, try a workshop or see what people are building :)",
    };
  if (step !== "email" && step !== "introduced") return {};
  const result = await Result.tryPromise(async () => {
    const member = await lookup();
    if (!member) return {};
    return step === "introduced" ? peer(member, profile, redis) : project(member, profile, redis);
  });
  const suggestion: Suggestion = result.unwrapOr({});
  if (step === "introduced") return suggestion;
  const text = suggestion.text ?? evergreen(profile);
  // A typed answer can supply the goal and interests together, bypassing the question.
  if (profile.goal === "night")
    return { ...suggestion, text: text + "\n\n" + (await calendarLink(cms)) };
  return { ...suggestion, text };
}
