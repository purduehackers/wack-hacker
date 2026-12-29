/**
 * @fileoverview Four identical posts in distinct channels suggest a compromised account.
 * Organizers can review ambiguous matches. Automatic removal needs fresh
 * confirmation of the author and exact text for each copy.
 */

import { Result } from "better-result";
import { MessageFlags, MessageType, RESTJSONErrorCodes, Routes } from "discord-api-types/v10";
import { DiscordAPIError, type Attachment, type Client, type Message } from "discord.js";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { messageOf, NotFound, Transient } from "../../shared/core/errors.ts";
import { retryable } from "../../shared/nonce.ts";
import { defineEvent } from "../framework/events.ts";

const WINDOW_MS = 120_000;
const MIN_CHANNELS = 4;
const NOTICE =
  "I removed repeated messages from your account in the Purdue Hackers server because they looked like spam. If this was a mistake, please contact an organizer.";

type Rest = Pick<Client["rest"], "get" | "delete" | "post" | "patch">;
type Post = Pick<
  Message,
  "id" | "channelId" | "guildId" | "type" | "createdTimestamp" | "content"
> & {
  readonly author: { id: string; send: (text: string) => Promise<unknown> };
  readonly client: { rest: Rest };
  readonly attachments: ReadonlyMap<string, Pick<Attachment, "name" | "size" | "contentType">>;
  readonly messageSnapshots: { size: number };
  readonly stickers: { size: number };
  readonly embeds: { length: number };
  readonly components: { length: number };
  readonly flags: { bitfield: number };
  readonly editedTimestamp?: Message["editedTimestamp"];
  readonly poll?: Message["poll"];
  readonly reference?: Message["reference"];
  readonly webhookId?: Message["webhookId"];
};

interface Copy {
  readonly id: string;
  readonly channelId: string;
  readonly at: number;
  readonly signature: bigint;
  readonly direct: boolean;
  state: "pending" | "gone" | "removed";
}

interface Spree {
  recent: Copy[];
  work: Promise<Result<void, Transient>>;
  alertId?: string;
  firstAlert?: { nonce: string; at: number };
  lastMatch: number;
  notified: boolean;
}

interface Moderation {
  readonly destination: string;
  readonly observe: (channelId: string) => boolean;
  readonly owns: (channelId: string) => boolean;
  readonly privateRoom: () => Promise<boolean>;
  readonly renew: () => Promise<boolean>;
}

/** Metadata can suggest a repeat for review, but cannot prove that two files match. */
function snapshot(message: Post): Copy {
  const files = Array.from(message.attachments.values(), (attachment) => [
    attachment.name,
    attachment.size,
    attachment.contentType,
  ]);
  return {
    id: message.id,
    channelId: message.channelId,
    at: message.createdTimestamp,
    signature: Bun.hash.wyhash(JSON.stringify([message.content, files])),
    direct:
      message.type === MessageType.Default &&
      message.content.trim().length > 0 &&
      !message.editedTimestamp &&
      !message.reference &&
      !message.webhookId &&
      !message.poll &&
      !(message.flags.bitfield & MessageFlags.HasSnapshot) &&
      message.messageSnapshots.size === 0 &&
      files.length === 0 &&
      message.stickers.size === 0 &&
      message.embeds.length === 0 &&
      message.components.length === 0,
    state: "pending",
  };
}

function distinctChannels(copies: readonly Copy[]) {
  return new Set(copies.map((copy) => copy.channelId));
}

const empty = z.tuple([]);
const plainText = z.object({
  id: z.string(),
  channel_id: z.string(),
  author: z.object({ id: z.string() }),
  content: z.string(),
  type: z.literal(MessageType.Default),
  edited_timestamp: z.null(),
  attachments: empty,
  embeds: empty,
  sticker_items: empty.optional(),
  stickers: empty.optional(),
  components: empty.optional(),
  message_snapshots: empty.optional(),
  flags: z.int().optional(),
  message_reference: z.never().optional(),
  webhook_id: z.never().optional(),
  poll: z.never().optional(),
});

/** A concurrent deletion is final but cannot justify a DM claiming we removed it. */
function discordFailure(cause: unknown, copy: Copy) {
  if (cause instanceof DiscordAPIError && cause.code === RESTJSONErrorCodes.UnknownMessage) {
    copy.state = "gone";
    return new NotFound({ kind: "message", id: copy.id });
  }
  return new Transient({ operation: `moderate message ${copy.id}`, detail: messageOf(cause) });
}

async function verify(message: Post, copy: Copy) {
  const current = await Result.tryPromise({
    try: () => message.client.rest.get(Routes.channelMessage(copy.channelId, copy.id)),
    catch: (cause) => discordFailure(cause, copy),
  });
  if (Result.isError(current)) return current;
  const fresh = plainText.safeParse(current.value).data;
  return Result.ok(
    fresh !== undefined &&
      fresh.id === copy.id &&
      fresh.channel_id === copy.channelId &&
      fresh.author.id === message.author.id &&
      fresh.content === message.content &&
      !((fresh.flags ?? 0) & MessageFlags.HasSnapshot),
  );
}

async function removeCopy(rest: Rest, copy: Copy) {
  const deleted = await Result.tryPromise({
    try: () => rest.delete(Routes.channelMessage(copy.channelId, copy.id)),
    catch: (cause) => discordFailure(cause, copy),
  });
  if (Result.isOk(deleted)) copy.state = "removed";
  return deleted;
}

/** Count prior removals so the fifth copy cannot outlive the first four. */
async function removeCopies(
  message: Post,
  spree: Spree,
  copies: readonly Copy[],
  policy: Moderation,
) {
  if (copies.some((copy) => !copy.direct || !policy.owns(copy.channelId))) return [];
  const pending = copies.filter((copy) => copy.state === "pending");
  const [checked, errors] = Result.partition(
    await Promise.all(pending.map((copy) => verify(message, copy))),
  );
  const failures = errors.filter((error) => Transient.is(error));
  if (
    !(await policy.privateRoom()) ||
    !(await policy.renew()) ||
    copies.some((copy) => !policy.owns(copy.channelId))
  )
    return failures;
  const mixed = spree.recent.some(
    (copy) => copy.signature !== copies[0]?.signature || !copy.direct,
  );
  const stale = copies.some((copy) => copy.at < Date.now() - WINDOW_MS);
  if (mixed || stale || failures.length || checked.includes(false)) return failures;
  const confirmed = copies.filter((copy) => copy.state !== "gone");
  if (distinctChannels(confirmed).size < MIN_CHANNELS) return failures;

  const [, rejected] = Result.partition(
    await Promise.all(
      pending
        .filter((copy) => copy.state === "pending")
        .map((copy) => removeCopy(message.client.rest, copy)),
    ),
  );
  return rejected.filter((error) => Transient.is(error));
}

function alertBody(author: string, copies: readonly Copy[], errors: number): string {
  const channels = [...distinctChannels(copies)];
  const removed = copies.filter((copy) => copy.state === "removed").length;
  const summary =
    removed > 0
      ? `Removed ${removed} of ${copies.length} messages.`
      : "No automatic removals. Please review any remaining messages.";
  // Link surviving copies so organizers can review ambiguous posts. Keep room for the summary.
  const surviving = new Map(
    copies.filter((copy) => copy.state === "pending").map((copy) => [copy.channelId, copy.id]),
  );
  const lines = channels.slice(0, 15).map((id) => {
    const post = surviving.get(id);
    return post ? `- https://discord.com/channels/${DISCORD_GUILD_ID}/${id}/${post}` : `- <#${id}>`;
  });
  if (channels.length > lines.length)
    lines.push(`…and ${channels.length - lines.length} more channels.`);
  if (errors) lines.push(`${errors} moderation requests failed.`);
  return [`# Repeated posts from <@${author}>`, summary, ...lines].join("\n");
}

async function alertOrganizers(
  rest: Rest,
  spree: Spree,
  content: string,
  policy: Moderation,
  source: string,
) {
  if (!(await policy.privateRoom()) || !(await policy.renew())) return Result.ok(undefined);
  const body = { content, allowed_mentions: { parse: [] } };
  const first = (spree.firstAlert ??= { nonce: "spam:" + source, at: Date.now() });
  if (!spree.alertId && !retryable(first.at, Date.now())) return Result.ok(undefined);
  const sent = await Result.tryPromise({
    try: () =>
      spree.alertId
        ? rest.patch(Routes.channelMessage(policy.destination, spree.alertId), { body })
        : rest.post(Routes.channelMessages(policy.destination), {
            body: { ...body, nonce: first.nonce, enforce_nonce: true },
          }),
    catch: (cause) => new Transient({ operation: "report spam", detail: messageOf(cause) }),
  });
  if (Result.isError(sent)) return sent;
  const alert = z.object({ id: z.string() }).safeParse(sent.value);
  if (!alert.success)
    return Result.err(
      new Transient({ operation: "report spam", detail: "Discord omitted the alert ID" }),
    );
  spree.alertId = alert.data.id;
  return Result.ok(undefined);
}

async function moderate(message: Post, spree: Spree, copies: readonly Copy[], policy: Moderation) {
  if (!(await policy.privateRoom()) || !(await policy.renew())) return Result.ok(undefined);
  const failures = await removeCopies(message, spree, copies, policy);
  const report = await alertOrganizers(
    message.client.rest,
    spree,
    alertBody(message.author.id, copies, failures.length),
    policy,
    message.id,
  );
  if (Result.isError(report)) failures.push(report.error);
  if (
    !spree.notified &&
    copies.some((copy) => copy.state === "removed") &&
    (await policy.renew())
  ) {
    spree.notified = true;
    const notice = await Result.tryPromise({
      try: () => message.author.send(NOTICE),
      catch: (cause) =>
        new Transient({ operation: "notify spam author", detail: messageOf(cause) }),
    });
    if (Result.isError(notice)) failures.push(notice.error);
  }
  if (failures.length === 0) return Result.ok(undefined);
  return Result.err(
    new Transient({
      operation: "moderate repeated posts",
      detail: failures.map(messageOf).join(", "),
    }),
  );
}

/** Keep each author's ordered moderation queue local to its gateway. */
export function createSpamDetector(policy: Moderation) {
  const sprees = new Map<string, Spree>();
  return {
    observe: async (message: Post): Promise<Result<void, Transient>> => {
      const now = Date.now();
      const cutoff = now - WINDOW_MS;
      if (
        message.guildId !== DISCORD_GUILD_ID ||
        !policy.observe(message.channelId) ||
        message.createdTimestamp < cutoff ||
        message.createdTimestamp > now
      )
        return Result.ok(undefined);
      const id = message.author.id;
      const previous = sprees.get(id);
      const recent = previous?.recent.filter((copy) => copy.at >= cutoff) ?? [];
      if (recent.some((copy) => copy.id === message.id)) return Result.ok(undefined);
      const spree: Spree =
        previous && recent.length && previous.lastMatch >= cutoff
          ? previous
          : {
              recent: [],
              work: previous?.work ?? Promise.resolve(Result.ok(undefined)),
              lastMatch: now,
              notified: false,
            };
      const copy = snapshot(message);
      const copies = [...recent, copy];
      spree.recent = copies;
      sprees.set(id, spree);
      if (
        distinctChannels(copies).size < MIN_CHANNELS ||
        recent.some((entry) => entry.signature !== copy.signature)
      )
        return Result.ok(undefined);
      // Queue before any await so concurrent copies share the alert and removal history.
      spree.lastMatch = now;
      spree.work = spree.work.then(() => moderate(message, spree, copies, policy));
      return spree.work;
    },
    sweep: () => {
      const cutoff = Date.now() - WINDOW_MS;
      for (const [id, spree] of sprees) {
        if (spree.recent.every((copy) => copy.at < cutoff)) sprees.delete(id);
      }
    },
  };
}

/** The event router filters bots and deduplicates Discord gateway replays. */
export function antiSpam(policy: Moderation) {
  const detector = createSpamDetector(policy);
  setInterval(detector.sweep, WINDOW_MS).unref();
  return defineEvent({
    name: "anti-spam",
    kind: "message",
    matches: (message) => policy.observe(message.channelId),
    dedupKey: (message) => message.id,
    handle: detector.observe,
  });
}
