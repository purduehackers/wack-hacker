/**
 * @fileoverview Publish complete Commit Overflow thread snapshots. Rebuild from
 * Discord on each change so removing a marker or deleting a thread retracts it.
 * Only accepted production updates earn reactions and enrollment.
 */
import { createHmac } from "node:crypto";

import { Result, type InferOk } from "better-result";
import type { MessageReaction } from "discord.js";
import { ChannelType, MessageFlags, PermissionFlagsBits } from "discord.js";
import type { Client, Message, ThreadChannel } from "discord.js";
import { z } from "zod";

import type { SaveGrant } from "../../shared/core/commit-overflow.ts";
import { DISCORD_IDS, DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { messageOf, Transient } from "../../shared/core/errors.ts";
import { jsonCodec } from "../../shared/core/json.ts";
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
  active?: () => Promise<boolean>;
  publishable?: () => Promise<boolean>;
};
export type SaveGrantReader = (message: string) => Promise<SaveGrant | undefined>;

/** Bind each delayed effect to the caller's channel or scheduled minute and the active writer. */
export function fenced(bridge: Bridge, renew: () => Promise<boolean>): Bridge {
  return {
    ...bridge,
    active: async () => (!bridge.active || (await bridge.active())) && renew(),
  };
}

/** Prefer production credentials and disable the preview when its window ends. */
export function bridgeFor(
  secret: string | undefined,
  preview: PreviewConfig | undefined,
  optedOut: Bridge["optedOut"],
  grant?: SaveGrantReader,
): Bridge | undefined {
  let bridge: Bridge | undefined;
  if (secret) bridge = { secret, optedOut };
  else if (preview && Date.now() < PREVIEW_END)
    bridge = { secret: preview.secret, preview, optedOut };
  if (bridge && grant) bridge.grant = grant;
  return bridge;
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
/** Render the pinned guide with the participant's portfolio and local reset time. */
export function welcomeMessage(handle: string) {
  return [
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
}
const GREEN = "1054579874616066068";
/** Accept the guild's green emoji and the standard green square. */
export function isMarker(name: string | undefined, id: string | undefined) {
  return id === GREEN || name === "🟩";
}
// The organizer's pinned guide must never occupy their one project slot.
export const ANNOUNCEMENT_THREAD = "1581764114433450064";
/** Only public project threads in the challenge forum can publish. */
export function seasonThread(thread: ThreadChannel) {
  return (
    thread.id !== ANNOUNCEMENT_THREAD &&
    thread.guildId === DISCORD_GUILD_ID &&
    thread.parentId === FORUM &&
    thread.type === ChannelType.PublicThread
  );
}
/** Restrict moderation to the project owner and designated guild roles. */
export function allowedReactor(actor: string, owner: string, roles: readonly string[]) {
  return (
    actor === owner ||
    roles.includes(DISCORD_IDS.roles.ORGANIZER) ||
    roles.includes(DISCORD_IDS.roles.HACK_BISHOP)
  );
}

/** Bind the timestamp to the exact JSON bytes sent to the portfolio site. */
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
  z.object({
    state: z.literal("ok"),
    handle: z.string().regex(/^[a-z0-9_.-]+$/u),
    accepted: z.array(z.string()),
  }),
  z.object({ state: z.enum(["duplicate", "stale"]) }),
]);
type Snapshot = NonNullable<InferOk<Awaited<ReturnType<typeof collectThread>>>>["snapshot"];

function syncFailure(cause: unknown) {
  return new Transient({ operation: "sync Commit Overflow", detail: messageOf(cause) });
}

async function deliver(
  secret: string,
  snapshot: Snapshot,
  preview?: PreviewConfig,
): Promise<Result<z.output<typeof accepted>, Transient>> {
  const signed = signedRequest(JSON.stringify(snapshot), secret);
  const response = await Result.tryPromise({
    try: () =>
      fetch((preview?.origin ?? SITE) + "/api/discord", {
        ...signed,
        headers: preview
          ? { ...signed.headers, "x-vercel-protection-bypass": preview.access }
          : signed.headers,
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      }),
    catch: syncFailure,
  });
  if (Result.isError(response)) return response;
  if (!response.value.ok)
    return Result.err(syncFailure(`Commit Overflow returned ${response.value.status}`));
  const body = await Result.tryPromise({ try: () => response.value.json(), catch: syncFailure });
  if (Result.isError(body)) return body;
  const parsed = accepted.safeParse(body.value);
  return parsed.success ? Result.ok(parsed.data) : Result.err(syncFailure(parsed.error));
}

async function moderator(
  message: Message,
  actor: string,
  owner: string,
): Promise<Result<boolean, Transient>> {
  const { guild } = message;
  if (!guild) return Result.ok(false);
  const member = await Result.tryPromise({
    try: () => guild.members.fetch({ user: actor, force: true }),
    catch: (cause) => cause,
  });
  if (Result.isError(member)) {
    const cause = member.error;
    // Discord's Unknown Member means the reactor has left the guild.
    if (cause instanceof Error && "code" in cause && cause.code === 10_007) return Result.ok(false);
    return Result.err(syncFailure(cause));
  }
  return Result.ok(allowedReactor(actor, owner, [...member.value.roles.cache.keys()]));
}
async function marked(message: Message, owner: string, grant?: SaveGrantReader) {
  for (const reaction of message.reactions.cache.values()) {
    if (!isMarker(reaction.emoji.name ?? undefined, reaction.emoji.id ?? undefined)) continue;
    const authorized = await authorizedMark(message, owner, reaction, grant);
    if (Result.isError(authorized) || authorized.value) return authorized;
  }
  return Result.ok(false);
}
/** The requester must still be the owner or a moderator when the thread syncs. */
async function delegatedMark(
  message: Message,
  owner: string,
  grant: SaveGrantReader,
): Promise<Result<boolean, Transient>> {
  const read = await Result.tryPromise({ try: () => grant(message.id), catch: syncFailure });
  if (Result.isError(read)) return read;
  const saved = read.value;
  if (
    !saved ||
    saved.owner !== owner ||
    saved.thread !== message.channelId ||
    saved.at < message.createdTimestamp ||
    saved.at > Date.now()
  )
    return Result.ok(false);
  return saved.by === owner ? Result.ok(true) : moderator(message, saved.by, owner);
}
async function authorizedMark(
  message: Message,
  owner: string,
  reaction: MessageReaction,
  grant?: SaveGrantReader,
): Promise<Result<boolean, Transient>> {
  let cursor: string | undefined;
  for (;;) {
    const page = await Result.tryPromise({
      try: () => reaction.users.fetch(cursor ? { limit: 100, after: cursor } : { limit: 100 }),
      catch: syncFailure,
    });
    if (Result.isError(page)) return page;
    const users = page.value;
    if (users.has(owner)) return Result.ok(true);
    for (const actor of users.values()) {
      if (actor.bot && actor.id !== message.client.user.id) continue;
      const authorized = actor.bot
        ? grant && (await delegatedMark(message, owner, grant))
        : await moderator(message, actor.id, owner);
      if (authorized && (Result.isError(authorized) || authorized.value)) return authorized;
    }
    if (users.size < 100) break;
    const next = users.lastKey();
    if (!next || next === cursor) return Result.err(syncFailure("Missing reaction cursor"));
    cursor = next;
  }
  return Result.ok(false);
}

async function history(thread: ThreadChannel): Promise<Result<Message[], Transient>> {
  const historyRows: Message[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await Result.tryPromise({
      try: () =>
        thread.messages.fetch(
          before ? { limit: 100, cache: false, before } : { limit: 100, cache: false },
        ),
      catch: syncFailure,
    });
    if (Result.isError(page)) return page;
    historyRows.push(...page.value.values());
    if (page.value.size < 100) return Result.ok(historyRows);
    const next = page.value.lastKey();
    if (!next || next === before) return Result.err(syncFailure("Missing message cursor"));
    before = next;
  }
}
/** Discord keeps a forward's original text and files on the snapshot. */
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

/**
 * Build one complete snapshot. Skipped projects return an empty success,
 * while a failed marker or history read blocks publication for this attempt.
 */
export async function collectThread(
  thread: ThreadChannel,
  optedOut: Bridge["optedOut"],
  deleted = false,
  grant?: SaveGrantReader,
) {
  if (!seasonThread(thread) || !thread.ownerId) return Result.ok(undefined);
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
    return Result.ok({
      snapshot: { ...common, deleted: true, posts: [] },
      historyRows: [],
      approved: [],
      unmarked: [],
    });
  }
  const preference = await Result.tryPromise({ try: () => optedOut(owner), catch: syncFailure });
  if (Result.isError(preference)) return preference;
  if (preference.value) return Result.ok(undefined);
  const rows = await history(thread);
  if (Result.isError(rows)) return rows;
  const historyRows = rows.value;
  const starter = historyRows.find((m) => m.id === thread.id);
  if (!starter || starter.author.bot || starter.author.id !== owner) return Result.ok(undefined);
  const approved: Message[] = [];
  const unmarked: Message[] = [];
  for (const message of historyRows) {
    if (message.author.id !== owner || message.id === thread.id || message.author.bot) continue;
    const marker = await marked(message, owner, grant);
    if (Result.isError(marker)) return marker;
    if (marker.value) approved.push(message);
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
      // A failed cache lookup should only omit this mention.
      Result.try(() => resolveMention(mentions, thread.guild, message, kind, id));
    }
    return entry;
  });
  return Result.ok({
    snapshot: {
      ...common,
      avatarHash: starter.author.avatar,
      posts,
      mentions,
    },
    historyRows,
    approved,
    unmarked,
  });
}

/** Publish eligible changes before updating acknowledgements or enrollment. */
export async function reconcile(
  thread: ThreadChannel,
  bridge: Bridge,
  deleted = false,
  publish = deliver,
): Promise<Result<void, Transient>> {
  if (!inScope(thread, bridge) || (bridge.active && !(await bridge.active()))) return Result.ok();
  const collected = await collectThread(thread, bridge.optedOut, deleted, bridge.grant);
  if (collected.isErr()) return collected;
  if (!collected.value) return Result.ok();
  const { snapshot, approved, unmarked, historyRows } = collected.value;
  if (!deleted) {
    if (bridge.publishable && !(await bridge.publishable())) return Result.ok();
    const preference = await Result.tryPromise({
      try: () => bridge.optedOut(snapshot.owner),
      catch: syncFailure,
    });
    if (Result.isError(preference)) return preference;
    if (preference.value) return Result.ok();
  }
  if (bridge.active && !(await bridge.active())) return Result.ok();
  const delivery = await publish(bridge.secret, snapshot, bridge.preview);
  if (Result.isError(delivery)) return delivery;
  const result = delivery.value;
  if (bridge.preview || deleted || result.state !== "ok" || thread.archived) return Result.ok();
  const acknowledged = await Result.tryPromise({
    try: () =>
      acknowledge(approved, unmarked, new Set(result.accepted), thread.client.user.id, bridge),
    catch: syncFailure,
  });
  if (Result.isError(acknowledged)) return acknowledged;
  return enroll(thread, snapshot.owner, historyRows, result.handle, bridge);
}

async function enroll(
  thread: ThreadChannel,
  owner: string,
  historyRows: readonly Message[],
  handle: string,
  bridge: Bridge,
) {
  return Result.tryPromise({
    try: async () => {
      const member = await thread.guild.members.fetch({ user: owner, force: true });
      if (bridge.active && !(await bridge.active())) return;
      if (!member.roles.cache.has(DISCORD_IDS.roles.COMMIT_OVERFLOW))
        await member.roles.add(
          DISCORD_IDS.roles.COMMIT_OVERFLOW,
          "Commit Overflow 2026 enrollment",
        );
      if (bridge.active && !(await bridge.active())) return;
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
      if (!welcome.pinned && (!bridge.active || (await bridge.active()))) await welcome.pin();
    },
    catch: syncFailure,
  });
}

async function acknowledge(
  approved: readonly Message[],
  unmarked: Message[],
  published: Set<string>,
  botId: string,
  bridge: Bridge,
) {
  for (const message of approved) {
    if (!published.has(message.id)) {
      if (message.reactions.cache.get("✅")?.me) unmarked.push(message);
      continue;
    }
    if (!message.reactions.cache.get("✅")?.me) {
      if (bridge.active && !(await bridge.active())) return;
      await message.react("✅");
    }
  }
  for (const message of unmarked) {
    if (bridge.active && !(await bridge.active())) return;
    await message.reactions.cache.get("✅")?.users.remove(botId);
  }
}

const running = new Map<string, Promise<Result<void, Transient>>>();
async function sync(thread: ThreadChannel, bridge: Bridge, deleted = false) {
  if (!inScope(thread, bridge)) return Result.ok();
  const prior = running.get(thread.id);
  // An unexpected SDK rejection must not prevent the next queued edit or deletion.
  const next = (prior ?? Promise.resolve()).then(async () => {
    const attempt = await Result.tryPromise({
      try: () => reconcile(thread, bridge, deleted),
      catch: syncFailure,
    });
    return Result.flatten(attempt);
  });
  running.set(thread.id, next);
  try {
    return await next;
  } finally {
    if (running.get(thread.id) === next) running.delete(thread.id);
  }
}
async function refresh(client: Client<true>, id: string, bridge: Bridge) {
  if (bridge.preview && (id !== bridge.preview.thread || Date.now() >= PREVIEW_END))
    return Result.ok();
  const cached = client.channels.cache.get(id);
  if (cached) return cached.isThread() ? sync(cached, bridge) : Result.ok();
  if (!bridge.preview) return Result.ok();
  const channel = await Result.tryPromise({
    try: () => client.channels.fetch(id),
    catch: syncFailure,
  });
  if (Result.isError(channel)) return channel;
  return channel.value?.isThread() ? sync(channel.value, bridge) : Result.ok();
}
async function pin(
  client: Client<true>,
  id: string,
  messageId: string,
  actor: string,
  bridge: Bridge,
) {
  const thread = client.channels.cache.get(id);
  if (!thread?.isThread() || !seasonThread(thread) || !thread.ownerId) return Result.ok();
  const found = await Result.tryPromise({
    try: () => thread.messages.fetch(messageId),
    catch: syncFailure,
  });
  if (Result.isError(found)) return found;
  const message = found.value;
  if (!message.pinnable || message.pinned) return Result.ok();
  if (actor !== thread.ownerId) {
    const permitted = await moderator(message, actor, thread.ownerId);
    if (Result.isError(permitted)) return permitted;
    if (!permitted.value) return Result.ok();
  }
  return Result.tryPromise({
    try: async () => {
      if (!bridge.active || (await bridge.active())) await message.pin();
    },
    catch: syncFailure,
  });
}
/** Register forum updates only while a production or preview bridge is active. */
export function commitEvents(bridge: Bridge | undefined): AnyEventHandler[] {
  if (!bridge) return [];
  return [
    defineEvent({
      kind: "threadCreate",
      name: "commit-overflow.join",
      dedupKey: (t) => t.id,
      handle: (t, { renew }) => sync(t, fenced(bridge, renew)),
    }),
    defineEvent({
      kind: "threadDelete",
      name: "commit-overflow.retire",
      handle: (t, { renew }) => sync(t, fenced(bridge, renew), true),
    }),
    defineEvent({
      kind: "message",
      name: "commit-overflow.reply",
      handle: (m, { client, renew }) => refresh(client, m.channelId, fenced(bridge, renew)),
    }),
    defineEvent({
      kind: "messageUpdate",
      name: "commit-overflow.edit",
      handle: ({ message }, { client, renew }) =>
        refresh(client, message.channelId, fenced(bridge, renew)),
    }),
    defineEvent({
      kind: "messageDelete",
      name: "commit-overflow.delete",
      handle: (m, { client, renew }) => refresh(client, m.channelId, fenced(bridge, renew)),
    }),
    defineEvent({
      kind: "reactionAdd",
      name: "commit-overflow.mark",
      handle: ({ reaction, user }, { client, renew }) =>
        !bridge.preview && reaction.emoji.name === "📌"
          ? pin(
              client,
              reaction.message.channelId,
              reaction.message.id,
              user.id,
              fenced(bridge, renew),
            )
          : isMarker(reaction.emoji.name ?? undefined, reaction.emoji.id ?? undefined)
            ? refresh(client, reaction.message.channelId, fenced(bridge, renew))
            : Promise.resolve(Result.ok()),
    }),
    defineEvent({
      kind: "reactionRemove",
      name: "commit-overflow.unmark",
      handle: ({ reaction }, { client, renew }) =>
        isMarker(reaction.emoji.name ?? undefined, reaction.emoji.id ?? undefined)
          ? refresh(client, reaction.message.channelId, fenced(bridge, renew))
          : Promise.resolve(Result.ok()),
    }),
  ];
}

/** Read every active and archived thread or fail the entire enumeration. */
export async function listForumThreads(
  client: Client<true>,
): Promise<Result<ThreadChannel[], Transient>> {
  const channel = await Result.tryPromise({
    try: () => client.channels.fetch(FORUM),
    catch: syncFailure,
  });
  if (Result.isError(channel)) return channel;
  const forum = channel.value;
  if (forum?.type !== ChannelType.GuildForum || forum.guildId !== DISCORD_GUILD_ID)
    return Result.err(syncFailure("Unexpected Commit Overflow forum"));
  const active = await Result.tryPromise({
    try: () => forum.threads.fetchActive(),
    catch: syncFailure,
  });
  if (Result.isError(active)) return active;
  const seasonThreads = [...active.value.threads.values()];
  let before: Date | undefined;
  for (;;) {
    const page = await Result.tryPromise({
      try: () => forum.threads.fetchArchived(before ? { limit: 100, before } : { limit: 100 }),
      catch: syncFailure,
    });
    if (Result.isError(page)) return page;
    seasonThreads.push(...page.value.threads.values());
    if (!page.value.hasMore) break;
    const cursor = page.value.threads.last()?.archivedAt;
    if (!cursor || cursor.getTime() === before?.getTime())
      return Result.err(syncFailure("Missing thread cursor"));
    before = cursor;
  }
  return Result.ok(seasonThreads);
}

/** Refresh expiring attachment URLs and repair gateway gaps without publishing partial snapshots. */
export function commitSchedule(bridge: Bridge): Schedule {
  return {
    name: "commit-overflow.reconcile",
    cron: "17 */3 * * *",
    run: async ({ client, renew }) => {
      const current = fenced(bridge, renew);
      if (
        (current.active && !(await current.active())) ||
        (current.publishable && !(await current.publishable()))
      )
        return Result.err(syncFailure("Forum access changed"));
      const seasonThreads = await listForumThreads(client);
      if (Result.isError(seasonThreads)) return seasonThreads;
      let failures = 0;
      for (const thread of seasonThreads.value) {
        if (current.active && !(await current.active()))
          return Result.err(syncFailure("Lost the gateway lease"));
        if (Result.isError(await sync(thread, current))) failures++;
      }
      return failures
        ? Result.err(
            syncFailure(`Could not reconcile ${failures} ${failures === 1 ? "thread" : "threads"}`),
          )
        : Result.ok();
    },
  };
}
