import { createHmac } from "node:crypto";

import type { SaveGrant } from "@repo/shared/commit-overflow";
import { DISCORD_IDS, DISCORD_GUILD_ID } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { jsonCodec } from "@repo/shared/json";
import { Result } from "@repo/shared/result";
import type { MessageReaction } from "discord.js";
import { ChannelType, Events, MessageFlags, PermissionFlagsBits } from "discord.js";
import type { Client, Message, ThreadChannel } from "discord.js";
import { z } from "zod";

import { defineEvent, type AnyEventHandler } from "../framework/events.ts";
import type { Schedule } from "../framework/schedules.ts";

const FORUM = DISCORD_IDS.channels.COMMIT_OVERFLOW;
export const SITE = "https://commit.purduehackers.com";
export const previewConfig = jsonCodec(
  z.strictObject({
    owner: z.string().regex(/^\d{15,22}$/u),
    thread: z.string().regex(/^\d{15,22}$/u),
    origin: z
      .string()
      .regex(/^https:\/\/commit-overflow-website-git-[a-z0-9-]+-purdue-hackers\.vercel\.app$/u),
    secret: z.string().min(32),
    access: z.string().min(16),
  }),
);
export type PreviewConfig = z.output<typeof previewConfig>;
export const PREVIEW_END = Date.parse("2026-12-21T06:00:00-05:00");
export type Bridge = {
  secret: string;
  optedOut: (owner: string) => Promise<boolean>;
  preview?: PreviewConfig;
  /** Wack Hacker's own marker counts only for a post someone asked it to save. */
  grant?: SaveGrantReader;
};
export type SaveGrantReader = (message: string) => Promise<SaveGrant | undefined>;
export function bridgeFor(
  secret: string | undefined,
  preview: PreviewConfig | undefined,
  optedOut: Bridge["optedOut"],
  grant?: SaveGrantReader,
): Bridge | undefined {
  const delegated = grant ? { grant } : {};
  if (secret) return { secret, optedOut, ...delegated };
  if (preview && Date.now() < PREVIEW_END)
    return { secret: preview.secret, preview, optedOut, ...delegated };
  return undefined;
}
function inScope(thread: ThreadChannel, bridge: Bridge) {
  const p = bridge.preview;
  return (
    seasonThread(thread) &&
    (!p || (Date.now() < PREVIEW_END && p.thread === thread.id && p.owner === thread.ownerId))
  );
}
const WELCOME = "Welcome to Commit Overflow!";
// 6 am in Indianapolis on opening day. Discord shows it in each reader's timezone.
const DAY_RESET = Date.parse("2026-12-21T06:00:00-05:00") / 1000;
export const welcomeMessage = (handle: string) =>
  [
    `${WELCOME} 🌲`,
    "",
    "Commit Overflow is Purdue Hackers' annual winter challenge! We want to see YOU make at least 10 commits to a project you work on during winter break. You can post updates on your project in this thread and use it however you wish! :)",
    "",
    "Quick tips:",
    "- React with 📌 to pin it in this channel",
    "- React with 🟩 to save a commit for the day",
    "",
    `Commit over the course of ten different days to earn your Commit Overflow badge! The day resets at <t:${DAY_RESET}:t> in your timezone!`,
    "",
    `✨ NEW ✨ You have a special [portfolio](${SITE}/@${handle}) for Commit Overflow now that you can share with friends! Sign in with ID and link your Discord account to customize your page!`,
    "",
    "GLHF :D",
  ].join("\n");
const GREEN = "1054579874616066068";
export const isMarker = (name: string | undefined, id: string | undefined) =>
  id === GREEN || name === "🟩";
// The organizer's pinned guide must never occupy their one project slot.
export const ANNOUNCEMENT_THREAD = "1581764114433450064";
export const seasonThread = (thread: ThreadChannel) =>
  thread.id !== ANNOUNCEMENT_THREAD &&
  thread.guildId === DISCORD_GUILD_ID &&
  thread.parentId === FORUM &&
  thread.type === ChannelType.PublicThread;
export const allowedReactor = (actor: string, owner: string, roles: readonly string[]) =>
  actor === owner ||
  roles.includes(DISCORD_IDS.roles.ORGANIZER) ||
  roles.includes(DISCORD_IDS.roles.HACK_BISHOP);

export function signedRequest(body: string, secret: string, time = Date.now()) {
  const stamp = String(time);
  return {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-commit-time": stamp,
      "x-commit-signature": createHmac("sha256", secret)
        .update(stamp + "." + body)
        .digest("hex"),
    },
  } as const;
}
const accepted = z.union([
  z.object({ state: z.literal("ok"), handle: z.string(), accepted: z.array(z.string()) }),
  z.object({ state: z.enum(["duplicate", "stale"]) }),
]);
type Snapshot = NonNullable<Awaited<ReturnType<typeof collectThread>>>["snapshot"];

async function deliver(secret: string, snapshot: Snapshot, preview?: PreviewConfig) {
  const signed = signedRequest(JSON.stringify(snapshot), secret);
  const response = await fetch((preview?.origin ?? SITE) + "/api/discord", {
    ...signed,
    headers: preview
      ? { ...signed.headers, "x-vercel-protection-bypass": preview.access }
      : signed.headers,
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`Commit Overflow returned ${response.status}`);
  return accepted.parse(await response.json());
}

async function moderator(message: Message, actor: string, owner: string) {
  const member = await message.guild?.members.fetch(actor).catch((err: unknown) => {
    if (err instanceof Error && "code" in err && err.code === 10_007) return undefined;
    throw err;
  });
  return member !== undefined && allowedReactor(actor, owner, [...member.roles.cache.keys()]);
}
async function marked(message: Message, owner: string, grant?: SaveGrantReader) {
  for (const reaction of message.reactions.cache.values()) {
    if (!isMarker(reaction.emoji.name ?? undefined, reaction.emoji.id ?? undefined)) continue;
    if (await authorizedMark(message, owner, reaction, grant)) return true;
  }
  return false;
}
// The requester must still be the owner or a moderator when the thread syncs.
async function delegatedMark(message: Message, owner: string, grant: SaveGrantReader) {
  const saved = await grant(message.id);
  if (!saved || saved.owner !== owner || saved.thread !== message.channelId) return false;
  return saved.by === owner || (await moderator(message, saved.by, owner));
}
async function authorizedMark(
  message: Message,
  owner: string,
  reaction: MessageReaction,
  grant?: SaveGrantReader,
) {
  let cursor: string | undefined;
  for (;;) {
    const users = await reaction.users.fetch({
      limit: 100,
      ...(cursor ? { after: cursor } : {}),
    });
    if (users.has(owner)) return true;
    for (const actor of users.values()) {
      if (actor.bot) {
        if (
          grant &&
          actor.id === message.client.user.id &&
          (await delegatedMark(message, owner, grant))
        )
          return true;
        continue;
      }
      if (await moderator(message, actor.id, owner)) return true;
    }
    if (users.size < 100) break;
    cursor = users.lastKey();
    if (!cursor) throw new Error("Missing reaction cursor");
  }
  return false;
}

async function history(thread: ThreadChannel) {
  const historyRows: Message[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await thread.messages.fetch({
      limit: 100,
      cache: false,
      ...(before ? { before } : {}),
    });
    historyRows.push(...page.values());
    if (page.size < 100) return historyRows;
    before = page.lastKey();
    if (!before) throw new Error("Missing message cursor");
  }
}
// Discord keeps a forward's original text and files on the snapshot, not the wrapper.
function forwardedParts(message: Message) {
  return [message, ...message.messageSnapshots.values()];
}
function publishedContent(message: Message) {
  return forwardedParts(message)
    .map((part) => part.content)
    .filter((value) => value !== "")
    .join("\n")
    .slice(0, 5000);
}
function publishedAttachments(message: Message) {
  const seen = new Set<string>();
  const attachments: {
    type: "image" | "video" | "file";
    alt: string;
    url: string;
  }[] = [];
  for (const part of forwardedParts(message)) {
    for (const file of part.attachments.values()) {
      const key = file.url.split("?")[0] ?? file.url;
      if (seen.has(key)) continue;
      seen.add(key);
      attachments.push({
        type: file.contentType?.startsWith("image/")
          ? "image"
          : file.contentType?.startsWith("video/")
            ? "video"
            : "file",
        alt: file.description ?? file.name,
        url: file.url,
      });
      if (attachments.length === 10) return attachments;
    }
  }
  return attachments;
}
interface Mentions {
  users: Record<string, string>;
  channels: Record<string, string>;
  roles: Record<string, { name: string; color?: string }>;
}

function resolveMention(
  mentions: Mentions,
  guild: ThreadChannel["guild"],
  message: Message,
  kind: string,
  id: string,
) {
  if (kind === "#") {
    const channel = guild.channels.cache.get(id);
    if (
      channel &&
      channel.guildId === guild.id &&
      !channel.isThread() &&
      channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)
    ) {
      mentions.channels[id] = channel.name;
    }
  } else if (kind === "@&") {
    const role = guild.roles.cache.get(id);
    if (role)
      mentions.roles[id] = role.color
        ? { name: role.name, color: role.hexColor }
        : { name: role.name };
  } else {
    const member = guild.members.cache.get(id);
    if (member) {
      mentions.users[id] = member.displayName;
      return;
    }
    const user = message.mentions.users.get(id) ?? message.client.users.cache.get(id);
    const name = user?.globalName ?? user?.username;
    if (name) mentions.users[id] = name;
  }
}

function publication(message: Message, historyRows: readonly Message[]) {
  return {
    message: message.id,
    author: message.author.id,
    content: publishedContent(message),
    posted: message.createdTimestamp,
    attachments: publishedAttachments(message),
    replies: historyRows.filter((m) => !m.author.bot && m.reference?.messageId === message.id)
      .length,
  };
}

export async function collectThread(
  thread: ThreadChannel,
  optedOut: Bridge["optedOut"],
  deleted = false,
  grant?: SaveGrantReader,
) {
  if (!seasonThread(thread) || !thread.ownerId) return;
  const observed = Date.now();
  const owner = thread.ownerId;
  const common = {
    guild: DISCORD_GUILD_ID,
    forum: FORUM,
    thread: thread.id,
    owner,
    observed,
    title: deleted ? "Removed" : thread.name,
    created: thread.createdTimestamp ?? observed,
  };
  if (deleted) {
    return {
      snapshot: { ...common, deleted: true, posts: [] },
      historyRows: [],
      approved: [],
      unmarked: [],
    };
  }
  if (await optedOut(owner)) return;
  const historyRows = await history(thread);
  const starter = historyRows.find((m) => m.id === thread.id);
  if (!starter || starter.author.bot || starter.author.id !== owner) return;
  const approved: Message[] = [];
  const unmarked: Message[] = [];
  for (const message of historyRows) {
    if (message.author.id !== owner || message.id === thread.id || message.author.bot) continue;
    if (await marked(message, owner, grant)) approved.push(message);
    else if (message.reactions.cache.get("✅")?.me) unmarked.push(message);
  }
  const mentions: Mentions = { users: {}, channels: {}, roles: {} };
  const seen = new Set<string>();
  const posts = approved.map((message) => {
    const entry = publication(message, historyRows);
    for (const [, kind, id] of entry.content.matchAll(/<(@&|@!?|#)([0-9]{1,20})>/g)) {
      if (!kind || !id) continue;
      const key = (kind === "@!" ? "@" : kind) + id;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        resolveMention(mentions, thread.guild, message, kind, id);
      } catch {
        // A failed cache lookup should only omit this mention.
      }
    }
    return entry;
  });
  return {
    snapshot: {
      ...common,
      avatarHash: starter.author.avatar,
      posts,
      mentions,
    },
    historyRows,
    approved,
    unmarked,
  };
}

export async function reconcile(
  thread: ThreadChannel,
  bridge: Bridge,
  deleted = false,
  publish = deliver,
) {
  if (!inScope(thread, bridge)) return;
  const collected = await collectThread(thread, bridge.optedOut, deleted, bridge.grant);
  if (!collected) return;
  const { snapshot, approved, unmarked, historyRows } = collected;
  const result = await publish(bridge.secret, snapshot, bridge.preview);
  if (bridge.preview || deleted || result.state !== "ok" || thread.archived) return;
  const { owner } = snapshot;
  await acknowledge(approved, unmarked, new Set(result.accepted), thread.client.user.id);
  await enroll(thread, owner, historyRows, result.handle);
}

async function enroll(
  thread: ThreadChannel,
  owner: string,
  historyRows: readonly Message[],
  handle: string,
) {
  const member = await thread.guild.members.fetch(owner);
  if (!member.roles.cache.has(DISCORD_IDS.roles.COMMIT_OVERFLOW))
    await member.roles.add(DISCORD_IDS.roles.COMMIT_OVERFLOW, "Commit Overflow 2026 enrollment");
  const welcome =
    historyRows.find(
      (m) => m.author.id === thread.client.user.id && m.content.startsWith(WELCOME),
    ) ??
    (await thread.send({
      content: welcomeMessage(handle),
      flags: MessageFlags.SuppressEmbeds,
      allowedMentions: { parse: [] },
      nonce: thread.id,
      enforceNonce: true,
    }));
  if (!welcome.pinned) await welcome.pin();
}

async function acknowledge(
  approved: readonly Message[],
  unmarked: Message[],
  published: Set<string>,
  botId: string,
) {
  for (const message of approved) {
    if (!published.has(message.id)) {
      if (message.reactions.cache.get("✅")?.me) unmarked.push(message);
      continue;
    }
    if (!message.reactions.cache.get("✅")?.me) await message.react("✅");
  }
  for (const message of unmarked) await message.reactions.cache.get("✅")?.users.remove(botId);
}

const running = new Map<string, Promise<void>>();
async function sync(thread: ThreadChannel, bridge: Bridge, deleted = false) {
  if (!inScope(thread, bridge)) return;
  const prior = running.get(thread.id);
  const next = (prior ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => reconcile(thread, bridge, deleted));
  running.set(thread.id, next);
  try {
    await next;
  } finally {
    if (running.get(thread.id) === next) running.delete(thread.id);
  }
}
function guarded(action: () => Promise<void>) {
  return Result.tryPromise({
    try: action,
    catch: (cause) =>
      new Transient({ operation: "sync Commit Overflow", detail: messageOf(cause) }),
  });
}
function refresh(client: Client<true>, id: string, bridge: Bridge) {
  return guarded(async () => {
    if (bridge.preview && (id !== bridge.preview.thread || Date.now() >= PREVIEW_END)) return;
    const channel =
      client.channels.cache.get(id) ??
      (bridge.preview ? await client.channels.fetch(id) : undefined);
    if (channel?.isThread()) await sync(channel, bridge);
  });
}
async function pin(client: Client<true>, id: string, messageId: string, actor: string) {
  const thread = client.channels.cache.get(id);
  if (!thread?.isThread() || !seasonThread(thread) || !thread.ownerId) return;
  const message = await thread.messages.fetch(messageId);
  if (!message.pinnable || message.pinned) return;
  if (actor === thread.ownerId || (await moderator(message, actor, thread.ownerId)))
    await message.pin();
}
// Catch changes missed while this gateway was offline, then rely on events.
export function attachPreviewRecovery(client: Client<true>, bridge: Bridge) {
  const preview = bridge.preview;
  if (!preview) return;
  const catchUp = () => {
    void refresh(client, preview.thread, bridge).then((result) => {
      if (Result.isError(result)) console.warn("Commit Overflow preview recovery failed");
      else console.info("Commit Overflow preview recovery complete");
    });
  };
  client.on(Events.ShardResume, catchUp);
  client.on(Events.ShardReady, catchUp);
  catchUp();
}
// The event router ignores bots, so the bot's own marker needs a direct listener.
export function attachDelegatedMarks(client: Client<true>, bridge: Bridge) {
  if (!bridge.grant) return;
  const onMark = (
    reaction: { emoji: { name: string | null; id: string | null }; message: { channelId: string } },
    user: { id: string },
  ) => {
    if (user.id !== client.user.id) return;
    if (!isMarker(reaction.emoji.name ?? undefined, reaction.emoji.id ?? undefined)) return;
    void refresh(client, reaction.message.channelId, bridge).then((result) => {
      if (Result.isError(result)) console.warn("Commit Overflow delegated save sync failed");
    });
  };
  client.on(Events.MessageReactionAdd, onMark);
  client.on(Events.MessageReactionRemove, onMark);
}
export function commitEvents(bridge: Bridge | undefined): AnyEventHandler[] {
  if (!bridge) return [];
  return [
    defineEvent({
      kind: "threadCreate",
      name: "commit-overflow.join",
      dedupKey: (t) => t.id,
      handle: (t) => guarded(() => sync(t, bridge)),
    }),
    defineEvent({
      kind: "threadDelete",
      name: "commit-overflow.retire",
      handle: (t) => guarded(() => sync(t, bridge, true)),
    }),
    defineEvent({
      kind: "message",
      name: "commit-overflow.reply",
      handle: (m, { client }) => refresh(client, m.channelId, bridge),
    }),
    defineEvent({
      kind: "messageUpdate",
      name: "commit-overflow.edit",
      handle: ({ message }, { client }) => refresh(client, message.channelId, bridge),
    }),
    defineEvent({
      kind: "messageDelete",
      name: "commit-overflow.delete",
      handle: (m, { client }) => refresh(client, m.channelId, bridge),
    }),
    defineEvent({
      kind: "reactionAdd",
      name: "commit-overflow.mark",
      handle: ({ reaction, user }, { client }) =>
        !bridge.preview && reaction.emoji.name === "📌"
          ? guarded(() => pin(client, reaction.message.channelId, reaction.message.id, user.id))
          : isMarker(reaction.emoji.name ?? undefined, reaction.emoji.id ?? undefined)
            ? refresh(client, reaction.message.channelId, bridge)
            : Promise.resolve(Result.ok()),
    }),
    defineEvent({
      kind: "reactionRemove",
      name: "commit-overflow.unmark",
      handle: ({ reaction }, { client }) =>
        isMarker(reaction.emoji.name ?? undefined, reaction.emoji.id ?? undefined)
          ? refresh(client, reaction.message.channelId, bridge)
          : Promise.resolve(Result.ok()),
    }),
  ];
}

export async function listForumThreads(client: Client<true>) {
  const forum = await client.channels.fetch(FORUM);
  if (forum?.type !== ChannelType.GuildForum || forum.guildId !== DISCORD_GUILD_ID)
    throw new Error("Unexpected Commit Overflow forum");
  const seasonThreads = [...(await forum.threads.fetchActive()).threads.values()];
  let before: Date | undefined;
  for (;;) {
    const page = await forum.threads.fetchArchived({
      limit: 100,
      ...(before ? { before } : {}),
    });
    seasonThreads.push(...page.threads.values());
    if (!page.hasMore) break;
    const cursor = page.threads.last()?.archivedAt;
    if (!cursor) throw new Error("Missing thread cursor");
    before = cursor;
  }
  return seasonThreads;
}

// Refresh expiring attachment URLs and repair gateway gaps without publishing partial snapshots.
export function commitSchedule(bridge: Bridge): Schedule {
  return {
    name: "commit-overflow.reconcile",
    cron: "17 */3 * * *",
    run: ({ client }) =>
      guarded(async () => {
        const seasonThreads = await listForumThreads(client);
        let failures = 0;
        for (const thread of seasonThreads) {
          try {
            await sync(thread, bridge);
          } catch {
            failures++;
          }
        }
        if (failures > 0) throw new Error(`Could not reconcile ${failures} threads`);
      }),
  };
}
