import type { REST } from "@discordjs/rest";
import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { httpStatusOf } from "@repo/shared/errors";
import { discordSnowflake } from "@repo/shared/formats";
import { ChannelType, MessageType, Routes } from "discord-api-types/v10";
import type { ToolContext } from "eve/tools";
import { z } from "zod";

/**
 * Discord reads and reactions for Commit Overflow threads.
 *
 * The bot owns publishing: it collects a thread, sends the site a full
 * snapshot, and adds ✅ to each accepted post. This module only finds the right
 * message and adds or removes Wack Hacker's own 🟩, which the bot honors while
 * a save grant exists for that message.
 */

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
  // Forwards keep the original body here; the wrapper is often empty.
  message_snapshots: z.array(snapshotSchema).default([]),
});
export type Message = z.output<typeof messageSchema>;

const isMarker = (emoji: { id: string | null; name: string | null }) =>
  emoji.id === CUSTOM_MARKER || emoji.name === MARKER;

export function reactionState(message: Message) {
  const reactions = message.reactions ?? [];
  const marker = reactions.filter((r) => isMarker(r.emoji));
  return {
    /** Someone reacted with the marker. The bot decides whether it counts. */
    marked: marker.length > 0,
    /** Wack Hacker's own marker, from a save it was asked to make. */
    savedByAgent: marker.some((r) => r.me),
    /** The site accepted the post and the bot acknowledged it. */
    published: reactions.some((r) => r.me && r.emoji.name === ACCEPTED),
  };
}

export const seasonThread = (thread: Thread) =>
  thread.id !== ANNOUNCEMENT_THREAD &&
  thread.guild_id === DISCORD_GUILD_ID &&
  thread.parent_id === FORUM &&
  thread.type === ChannelType.PublicThread;

export const messageLink = (thread: string, message?: string) =>
  `https://discord.com/channels/${DISCORD_GUILD_ID}/${thread}${message ? "/" + message : ""}`;

const linkPattern =
  /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})\/?$/u;
/** A message link, or a bare ID in the thread the conversation is in. */
export function parseMessageRef(ref: string, contextChannel: string | undefined) {
  const link = linkPattern.exec(ref.trim());
  if (link) {
    const [, guild, channel, message] = link;
    return guild === DISCORD_GUILD_ID && channel && message ? { channel, message } : undefined;
  }
  const id = discordSnowflake.safeParse(ref.trim()).data;
  return id && contextChannel ? { channel: contextChannel, message: id } : undefined;
}

/** The Discord member making this request, from the delivery's own attributes. */
export function requesterOf(ctx: ToolContext) {
  const current = ctx.session.auth.current;
  if (current?.authenticator !== "discord") return undefined;
  const attributes = current.attributes;
  if (attributes.guildId !== DISCORD_GUILD_ID) return undefined;
  const id = discordSnowflake.safeParse(current.principalId).data;
  if (!id) return undefined;
  const channel = z
    .string()
    .optional()
    .parse(attributes.threadId ?? attributes.channelId);
  const requestMessage = z.string().optional().parse(attributes.discordMessageId);
  return { id, channel, requestMessage };
}

async function getOrMissing<T extends z.ZodType>(
  rest: Rest,
  route: `/${string}`,
  schema: T,
  signal: AbortSignal,
): Promise<z.output<T> | undefined> {
  try {
    return schema.parse(await rest.get(route, { signal }));
  } catch (cause) {
    const status = httpStatusOf(cause);
    if (status === 404 || status === 403) return undefined;
    throw cause;
  }
}

export const fetchThread = (rest: Rest, id: string, signal: AbortSignal) =>
  getOrMissing(rest, Routes.channel(id), threadSchema, signal);

export const fetchMessage = (rest: Rest, channel: string, id: string, signal: AbortSignal) =>
  getOrMissing(rest, Routes.channelMessage(channel, id), messageSchema, signal);

/** Fresh roles, not the delivery's snapshot: an organizer may act for a builder. */
export async function isModerator(rest: Rest, user: string, signal: AbortSignal) {
  const member = await getOrMissing(
    rest,
    Routes.guildMember(DISCORD_GUILD_ID, user),
    z.object({ roles: z.array(z.string()) }),
    signal,
  );
  return (
    member?.roles.some(
      (role) => role === DISCORD_IDS.roles.ORGANIZER || role === DISCORD_IDS.roles.HACK_BISHOP,
    ) ?? false
  );
}

const threadList = z.object({
  threads: z.array(threadSchema),
  has_more: z.boolean().optional(),
});

/** A member has at most one project thread per season. */
export async function findProjectThread(
  rest: Rest,
  owner: string,
  hint: string | undefined,
  signal: AbortSignal,
) {
  if (hint) {
    const thread = await fetchThread(rest, hint, signal);
    if (thread && seasonThread(thread) && thread.owner_id === owner) return thread;
  }
  const active = threadList.parse(
    await rest.get(Routes.guildActiveThreads(DISCORD_GUILD_ID), { signal }),
  );
  const live = active.threads.find((t) => seasonThread(t) && t.owner_id === owner);
  if (live) return live;
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const query = new URLSearchParams({ limit: "100", ...(before ? { before } : {}) });
    const archived = z
      .object({
        threads: z.array(
          threadSchema.extend({
            thread_metadata: z.object({ archived: z.boolean(), archive_timestamp: z.string() }),
          }),
        ),
        has_more: z.boolean(),
      })
      .parse(await rest.get(Routes.channelThreads(FORUM, "public"), { query, signal }));
    const found = archived.threads.find((t) => seasonThread(t) && t.owner_id === owner);
    if (found) return found;
    before = archived.threads.at(-1)?.thread_metadata.archive_timestamp;
    if (!archived.has_more || !before) break;
  }
  return undefined;
}

const PLAIN = new Set<number>([MessageType.Default, MessageType.Reply]);

/** A post the bot would collect: the owner's own text, never the starter message or a system notice. */
export const isOwnerPost = (thread: Thread, message: Message) =>
  message.author.id === thread.owner_id &&
  !message.author.bot &&
  message.id !== thread.id &&
  PLAIN.has(message.type);

/** The owner's own posts, newest first. Never the starter message or system notices. */
export async function ownerPosts(
  rest: Rest,
  thread: Thread,
  signal: AbortSignal,
  options: { limit: number; exclude?: string | undefined },
) {
  const query = new URLSearchParams({ limit: "100" });
  const page = z
    .array(messageSchema)
    .parse(await rest.get(Routes.channelMessages(thread.id), { query, signal }));
  return page
    .filter((m) => isOwnerPost(thread, m) && m.id !== options.exclude)
    .slice(0, options.limit);
}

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

export async function addMarker(rest: Rest, channel: string, message: string) {
  await rest.put(Routes.channelMessageOwnReaction(channel, message, encodeURIComponent(MARKER)));
}

export async function removeOwnMarker(rest: Rest, channel: string, message: string) {
  await rest.delete(Routes.channelMessageOwnReaction(channel, message, encodeURIComponent(MARKER)));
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
  try {
    await rest.delete(Routes.channelMessageUserReaction(channel, message, emoji, user));
    return true;
  } catch (cause) {
    if (httpStatusOf(cause) === 403) return false;
    throw cause;
  }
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
  const users = z
    .array(z.object({ id: discordSnowflake, bot: z.boolean().optional() }))
    .parse(
      await rest.get(Routes.channelMessageReaction(channel, message, emoji), { query, signal }),
    );
  return users.filter((u) => !u.bot).map((u) => u.id);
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
    if (signal.aborted) return false;
    const current = await fetchMessage(rest, channel, message, signal);
    if (current && reactionState(current).published) return true;
  }
  return false;
}
