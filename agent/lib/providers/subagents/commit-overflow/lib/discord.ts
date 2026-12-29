/**
 * @fileoverview Discord project threads, post summaries and reactions for Commit Overflow.
 * The bot publishes posts and adds ✅ after the site accepts them.
 * A save grant lets the agent mark an update with 🟩 on the owner's behalf.
 */
import type { REST } from "@discordjs/rest";
import { Result } from "better-result";
import { ChannelType, MessageType, Routes } from "discord-api-types/v10";
import type { ToolContext } from "eve/tools";
import { z } from "zod";

import { DISCORD_GUILD_ID, DISCORD_IDS } from "../../../../../../shared/core/discord/index.ts";
import {
  InvalidInput,
  UpstreamError,
  type Transient,
} from "../../../../../../shared/core/errors.ts";
import { discordSnowflake } from "../../../../../../shared/core/formats.ts";
import { discordFailure } from "../../../lib/commit-overflow/avatar.ts";

export const FORUM = DISCORD_IDS.channels.COMMIT_OVERFLOW;
// The organizers' pinned guide is a forum thread, never a project.
export const ANNOUNCEMENT_THREAD = "1581764114433450064";
export const MARKER = "🟩";
const CUSTOM_MARKER = "1054579874616066068";
const ACCEPTED = "✅";

export type Rest = Pick<REST, "get" | "put" | "delete">;

const threadSchema = z.object({
  id: discordSnowflake,
  type: z.number(),
  guild_id: z.string().optional(),
  parent_id: z.string().nullable().optional(),
  owner_id: z.string().optional(),
  name: z.string().optional(),
  thread_metadata: z.object({ archived: z.boolean(), locked: z.boolean().optional() }).optional(),
});
export type Thread = z.output<typeof threadSchema>;

const reactionSchema = z.object({
  count: z.int(),
  me: z.boolean(),
  emoji: z.object({ id: z.string().nullable(), name: z.string().nullable() }),
});
const attachmentSchema = z.object({ id: z.string() });
const snapshotSchema = z.object({
  message: z.object({
    content: z.string().default(""),
    attachments: z.array(attachmentSchema).default([]),
  }),
});
const messageSchema = z.object({
  id: discordSnowflake,
  channel_id: discordSnowflake,
  type: z.number(),
  content: z.string(),
  timestamp: z.string(),
  author: z.object({ id: discordSnowflake, bot: z.boolean().optional() }),
  attachments: z.array(attachmentSchema).default([]),
  reactions: z.array(reactionSchema).optional(),
  // Forwards keep the original body here. The wrapper is often empty.
  message_snapshots: z.array(snapshotSchema).default([]),
});
export type Message = z.output<typeof messageSchema>;

const isMarker = (emoji: { id: string | null; name: string | null }) =>
  emoji.id === CUSTOM_MARKER || emoji.name === MARKER;

/** Separate member reactions, the agent's own marker and site acceptance. */
export function reactionState(message: Message) {
  const reactions = message.reactions ?? [];
  const marker = reactions.filter((r) => isMarker(r.emoji));
  return {
    /** Someone reacted with the marker. The bot decides whether it counts. */
    marked: marker.length > 0,
    savedByAgent: marker.some((r) => r.me),
    /** The site accepted the post and the bot acknowledged it. */
    published: reactions.some((r) => r.me && r.emoji.name === ACCEPTED),
  };
}

/** Exclude the pinned guide and threads outside this season's forum. */
export function seasonThread(thread: Thread) {
  return (
    thread.id !== ANNOUNCEMENT_THREAD &&
    thread.guild_id === DISCORD_GUILD_ID &&
    thread.parent_id === FORUM &&
    thread.type === ChannelType.PublicThread
  );
}

/** Link to the thread or one specific update in the Purdue Hackers server. */
export function messageLink(thread: string, message?: string) {
  return `https://discord.com/channels/${DISCORD_GUILD_ID}/${thread}${message ? "/" + message : ""}`;
}

const linkPattern =
  /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})\/?$/u;
const messageRef = z.object({ channel: discordSnowflake, message: discordSnowflake });

/** Accept links from the home server or bare message IDs in the current thread. */
export function parseMessageRef(ref: string, contextChannel: string | undefined) {
  const input = ref.trim();
  const link = linkPattern.exec(input);
  const parsed = messageRef.safeParse(
    link ? { channel: link[2], message: link[3] } : { channel: contextChannel, message: input },
  );
  if (!parsed.success || (link && link[1] !== DISCORD_GUILD_ID)) {
    return Result.err(
      new InvalidInput({
        subject: "message",
        issues: ["That is not a Purdue Hackers Discord message link or message ID."],
      }),
    );
  }
  return Result.ok(parsed.data);
}

const requesterSchema = z.object({
  authenticator: z.literal("discord"),
  guild: z.literal(DISCORD_GUILD_ID),
  id: discordSnowflake,
  channel: discordSnowflake.optional(),
  requestMessage: z.string().optional(),
});

/** Trust only the authenticated Discord delivery for the home server. */
export function requesterOf(current: ToolContext["session"]["auth"]["current"]) {
  const attributes = current?.attributes;
  return requesterSchema.safeParse({
    authenticator: current?.authenticator,
    guild: attributes?.guildId,
    id: current?.principalId,
    channel: attributes?.threadId || attributes?.channelId,
    requestMessage: attributes?.discordMessageId,
  }).data;
}

type DiscordError = Transient | UpstreamError;

async function readDiscord<S extends z.ZodType>(
  rest: Rest,
  route: `/${string}`,
  schema: S,
  signal: AbortSignal,
  query?: URLSearchParams,
): Promise<Result<z.output<S>, DiscordError>> {
  const response = await Result.tryPromise({
    try: () => rest.get(route, query ? { query, signal } : { signal }),
    catch: discordFailure,
  });
  if (Result.isError(response)) return Result.err(response.error);
  const parsed = schema.safeParse(response.value);
  if (!parsed.success) {
    return Result.err(
      new UpstreamError({ service: "Discord", status: 502, detail: "Unexpected response format" }),
    );
  }
  return Result.ok(parsed.data);
}

async function getOrMissing<S extends z.ZodType>(
  rest: Rest,
  route: `/${string}`,
  schema: S,
  signal: AbortSignal,
): Promise<Result<z.output<S> | undefined, DiscordError>> {
  const response = await readDiscord(rest, route, schema, signal);
  if (
    Result.isError(response) &&
    UpstreamError.is(response.error) &&
    (response.error.status === 403 || response.error.status === 404)
  )
    return Result.ok(undefined);
  return response;
}

/** Treat a private or missing thread as unavailable to this caller. */
export function fetchThread(rest: Rest, id: string, signal: AbortSignal) {
  return getOrMissing(rest, Routes.channel(id), threadSchema, signal);
}

/** Treat a private or deleted post as unavailable to this caller. */
export function fetchMessage(rest: Rest, channel: string, id: string, signal: AbortSignal) {
  return getOrMissing(rest, Routes.channelMessage(channel, id), messageSchema, signal);
}

/** Check current roles because an organizer can act on another member's behalf. */
export async function isModerator(rest: Rest, user: string, signal: AbortSignal) {
  const member = await getOrMissing(
    rest,
    Routes.guildMember(DISCORD_GUILD_ID, user),
    z.object({ roles: z.array(z.string()) }),
    signal,
  );
  return member.map(
    (value) =>
      value?.roles.some(
        (role) => role === DISCORD_IDS.roles.ORGANIZER || role === DISCORD_IDS.roles.HACK_BISHOP,
      ) ?? false,
  );
}

const activeThreads = z.object({ threads: z.array(threadSchema) });
const archivedThreads = z.object({
  threads: z.array(
    threadSchema.extend({
      thread_metadata: z.object({ archived: z.boolean(), archive_timestamp: z.string() }),
    }),
  ),
  has_more: z.boolean(),
});

/** Try known threads before a forum search. A member has at most one project each season. */
export function findProjectThread(
  rest: Rest,
  owner: string,
  hints: readonly (string | undefined)[],
  signal: AbortSignal,
) {
  const matches = (thread: Thread) => seasonThread(thread) && thread.owner_id === owner;
  return Result.gen(async function* () {
    for (const hint of new Set(hints)) {
      if (!hint) continue;
      const thread = yield* Result.await(fetchThread(rest, hint, signal));
      if (thread && matches(thread)) return Result.ok(thread);
    }
    const active = yield* Result.await(
      readDiscord(rest, Routes.guildActiveThreads(DISCORD_GUILD_ID), activeThreads, signal),
    );
    const live = active.threads.find(matches);
    if (live) return Result.ok(live);
    for (let page = 0, before = ""; page < 10; page++) {
      const query = new URLSearchParams({ limit: "100" });
      if (before) query.set("before", before);
      const archived = yield* Result.await(
        readDiscord(rest, Routes.channelThreads(FORUM, "public"), archivedThreads, signal, query),
      );
      const found = archived.threads.find(matches);
      if (found) return Result.ok(found);
      before = archived.threads.at(-1)?.thread_metadata.archive_timestamp ?? "";
      if (!archived.has_more || !before) break;
    }
    return Result.ok(undefined);
  });
}

const PLAIN = new Set<number>([MessageType.Default, MessageType.Reply]);

/** Keep the thread owner's own updates and exclude starter posts and system notices. */
export function isOwnerPost(thread: Thread, message: Message) {
  return (
    message.channel_id === thread.id &&
    message.author.id === thread.owner_id &&
    !message.author.bot &&
    message.id !== thread.id &&
    PLAIN.has(message.type)
  );
}

/** Return the owner's latest updates, without the request itself. */
export async function ownerPosts(
  rest: Rest,
  thread: Thread,
  signal: AbortSignal,
  options: { limit: number; exclude?: string | undefined },
) {
  const query = new URLSearchParams({ limit: "100" });
  const page = await readDiscord(
    rest,
    Routes.channelMessages(thread.id),
    z.array(messageSchema),
    signal,
    query,
  );
  return page.map((messages) =>
    messages
      .filter((m) => isOwnerPost(thread, m) && m.id !== options.exclude)
      .slice(0, options.limit),
  );
}

/** Include snapshots because a forwarded post can have an empty wrapper. */
export function resolvedPost(message: Message) {
  const forwarded = message.message_snapshots;
  return {
    content: [message.content, ...forwarded.map((entry) => entry.message.content)]
      .filter((value) => value !== "")
      .join("\n"),
    attachments:
      message.attachments.length +
      forwarded.reduce((count, entry) => count + entry.message.attachments.length, 0),
  };
}

/** Provide a short excerpt and the state of each reaction for tool replies. */
export function postSummary(thread: Thread, message: Message) {
  const resolved = resolvedPost(message);
  const text = resolved.content.replace(/\s+/gu, " ").trim();
  return {
    message: message.id,
    link: messageLink(thread.id, message.id),
    posted: message.timestamp,
    excerpt: text.length > 160 ? text.slice(0, 159).trimEnd() + "…" : text,
    attachments: resolved.attachments,
    ...reactionState(message),
  };
}

/** Add the bot marker only after the save grant exists. */
export function addMarker(rest: Rest, channel: string, message: string) {
  return Result.tryPromise({
    try: () =>
      rest.put(Routes.channelMessageOwnReaction(channel, message, encodeURIComponent(MARKER))),
    catch: discordFailure,
  });
}

/** Remove the bot marker after revocation of the save grant. */
export function removeOwnMarker(rest: Rest, channel: string, message: string) {
  return Result.tryPromise({
    try: () =>
      rest.delete(Routes.channelMessageOwnReaction(channel, message, encodeURIComponent(MARKER))),
    catch: discordFailure,
  });
}

/** Route segments for each marker reaction on a message, standard or custom. */
export function markerEmojis(message: Message) {
  return (message.reactions ?? [])
    .filter((r) => isMarker(r.emoji))
    .map((r) => encodeURIComponent(r.emoji.id ? `${r.emoji.name ?? "_"}:${r.emoji.id}` : MARKER));
}

/** Needs Manage Messages. Reports whether Discord allowed it. */
export async function removeUserMarker(
  rest: Rest,
  channel: string,
  message: string,
  emoji: string,
  user: string,
) {
  const removed = await Result.tryPromise({
    try: () => rest.delete(Routes.channelMessageUserReaction(channel, message, emoji, user)),
    catch: discordFailure,
  });
  if (Result.isOk(removed)) return Result.ok(true);
  if (UpstreamError.is(removed.error) && removed.error.status === 403) return Result.ok(false);
  return Result.err(removed.error);
}

/** Members other than bots who reacted with the 🟩 marker. */
export async function markerUsers(
  rest: Rest,
  channel: string,
  message: string,
  emoji: string,
  signal: AbortSignal,
) {
  const query = new URLSearchParams({ limit: "100" });
  const users = await readDiscord(
    rest,
    Routes.channelMessageReaction(channel, message, emoji),
    z.array(z.object({ id: discordSnowflake, bot: z.boolean().optional() })),
    signal,
    query,
  );
  return users.map((members) => members.filter((u) => !u.bot).map((u) => u.id));
}

/** Wait briefly for the bot's ✅, which follows a successful site sync. */
export async function awaitAcceptance(
  rest: Rest,
  channel: string,
  message: string,
  signal: AbortSignal,
  { attempts = 6, delayMs = 1_500 } = {},
) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (signal.aborted) return Result.ok(false);
    const current = await fetchMessage(rest, channel, message, signal);
    if (Result.isError(current)) return Result.err(current.error);
    if (current.value && reactionState(current.value).published) return Result.ok(true);
  }
  return Result.ok(false);
}
