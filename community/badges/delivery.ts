/** @fileoverview A single Discord reply follows each badge submission through workshop publication. */

import { Result } from "better-result";
import { Routes, RESTJSONErrorCodes } from "discord-api-types/v10";
import { DiscordAPIError, type Client } from "discord.js";
import { z } from "zod";

import { workshopSettings } from "../../shared/core/env/badges.ts";
import { InvalidInput, Transient, UpstreamError } from "../../shared/core/errors.ts";
import type { KnownError } from "../../shared/core/errors.ts";
import { discordSnowflake } from "../../shared/core/formats.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";
import { includesChannel } from "../../shared/discord-ids.ts";
import type { Schedule } from "../framework/schedules.ts";
import { badgeControls } from "./access.ts";
import { previewChannel, previewOrigin, previewTransport } from "./preview.ts";
import { createBadgeClient, type BadgeStatus } from "./service.ts";

export interface BadgeSettings {
  readonly badgesUrl?: string | undefined;
  readonly badgesSecret?: string | undefined;
  readonly badgesChannelId?: string | undefined;
  readonly redis: Pick<RedisClient, "eval">;
}

export interface BadgeIntegration {
  readonly channelId: string;
  readonly redis: BadgeSettings["redis"];
  readonly api: ReturnType<typeof createBadgeClient>;
}

type Renew = () => Promise<boolean>;

/** Both a dedicated workshop credential and an approved parent must match. */
export function configuredBadges(
  redis: BadgeSettings["redis"],
  parents: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const dedicated = env.BADGES_API_SECRET;
  const share = env.BADGES_VERCEL_BYPASS;
  const preview = URL.parse(env.BADGES_URL ?? "")?.origin === previewOrigin;
  const reserved = [env.AGENT_INGRESS_SECRET, env.BOT_INGRESS_SECRET, env.DISCORD_BOT_TOKEN];
  if (
    !dedicated ||
    reserved.includes(dedicated) ||
    preview !== (env.BADGES_CHANNEL_ID === previewChannel) ||
    (share && (!preview || share === dedicated || reserved.includes(share)))
  )
    return { enabled: false } as const;
  const badges = badgeIntegration(
    {
      redis,
      badgesChannelId: env.BADGES_CHANNEL_ID,
      badgesUrl: env.BADGES_URL,
      badgesSecret: dedicated,
    },
    share ? previewTransport(share) : undefined,
  );
  if (!badges.enabled || !includesChannel(parents, badges.channelId))
    return { enabled: false } as const;
  return badges;
}

/** Keep the command and its polling job available only with a usable connection. */
export function badgeIntegration(
  settings: BadgeSettings,
  transport?: ReturnType<typeof previewTransport>,
) {
  const config = workshopSettings.safeParse({
    BADGES_URL: settings.badgesUrl,
    BADGES_API_SECRET: settings.badgesSecret,
    BADGES_CHANNEL_ID: settings.badgesChannelId,
  });
  if (!config.success) return { enabled: false } as const;
  const { BADGES_URL, BADGES_API_SECRET, BADGES_CHANNEL_ID } = config.data;
  return {
    enabled: true,
    channelId: BADGES_CHANNEL_ID,
    redis: settings.redis,
    api: createBadgeClient(BADGES_URL, BADGES_API_SECRET, BADGES_CHANNEL_ID, transport),
  } as const;
}

const receipt = z.strictObject({
  threadId: discordSnowflake,
  userId: discordSnowflake,
  messageId: discordSnowflake,
  replyId: discordSnowflake,
  startedAt: z.int().positive(),
});

export type BadgeReceipt = z.output<typeof receipt>;
type Rest = Pick<Client["rest"], "get" | "patch">;

export const PENDING =
  "Checking your badge files with the workshop. I'll update this reply. No need to resubmit.";
const RECHECK_MS = 120_000;
const RETENTION_MS = 30 * 86_400_000;

const replySchema = z.object({
  id: discordSnowflake,
  author: z.object({ id: discordSnowflake }),
  channel_id: discordSnowflake,
  interaction_metadata: z.object({
    id: discordSnowflake,
    user: z.object({ id: discordSnowflake }),
  }),
  content: z.string(),
  embeds: z
    .array(z.object({ description: z.string().optional(), footer: z.object({ text: z.string() }) }))
    .max(1),
  components: z
    .array(
      z.object({
        components: z.array(z.object({ custom_id: z.string().optional() })).max(1),
      }),
    )
    .max(1)
    .default([]),
});

function label(status: BadgeStatus, preview: boolean) {
  switch (status.step) {
    case "draft":
      return "Your badge artwork is ready for review.";
    case "confirmed":
      return preview
        ? "Artwork confirmed. A Badger or organizer can now publish a private preview."
        : "Artwork confirmed. A Badger or organizer can now publish it.";
    case "publishing":
      return preview ? "Preparing your private badge preview…" : "Publishing your badge…";
    case "done":
      return preview
        ? `Your private badge preview is ready. [Open the private archive](${status.published})`
        : `Your badge is published. [Open the cutting files](${status.published})`;
    case "error":
      return "Badge production needs attention. Please contact a Badger.";
  }
}

function problem(operation: string) {
  return new Transient({ operation, detail: "Badge status delivery unavailable." });
}

// Reserve entries before network work. Slow down older drafts to keep inactive threads inexpensive.
const CLAIM = `
local due = redis.call("ZRANGEBYSCORE", KEYS[1], "-inf", ARGV[1], "LIMIT", 0, 10)
local now = tonumber(ARGV[1])
for _, item in ipairs(due) do
  local age = now - cjson.decode(item).startedAt
  local delay = tonumber(ARGV[2])
  if age > 86400000 then delay = 7200000
  elseif age > 3600000 then delay = 900000 end
  redis.call("ZADD", KEYS[1], now + delay, item)
end
return due
`;
const TRACK = 'return redis.call("ZADD", KEYS[1], "NX", ARGV[1], ARGV[2])';
const RETIRE = 'return redis.call("ZREM", KEYS[1], ARGV[1])';

function queue(badges: BadgeIntegration, script: string, args: (string | number)[]) {
  return Result.tryPromise({
    try: () => badges.redis.eval(script, [`badges:replies:v1:${badges.channelId}`], args),
    catch: () => problem("track badge status"),
  });
}

/** Persist only IDs before submitting. Reconciliation needs neither artwork URLs nor interaction tokens. */
export async function trackBadge(badges: BadgeIntegration, item: BadgeReceipt) {
  const saved = await queue(badges, TRACK, [item.startedAt + RECHECK_MS, JSON.stringify(item)]);
  if (Result.isError(saved)) return saved;
  return Result.ok(saved.value === 1);
}

/** Remove only this submission. Another review may now occupy the same thread. */
export async function retireBadge(badges: BadgeIntegration, item: BadgeReceipt) {
  const removed = await queue(badges, RETIRE, [JSON.stringify(item)]);
  if (Result.isError(removed)) return removed;
  return Result.ok();
}

function sameReply(reply: z.output<typeof replySchema>, botId: string, item: BadgeReceipt) {
  return (
    reply.id === item.replyId &&
    reply.author.id === botId &&
    reply.channel_id === item.threadId &&
    reply.interaction_metadata.id === item.messageId &&
    reply.interaction_metadata.user.id === item.userId
  );
}

/** Remove obsolete public sign-in links even if the workshop revision has not changed. */
function sameContent(
  reply: z.output<typeof replySchema>,
  description: string,
  components: ReturnType<typeof badgeControls>,
) {
  return (
    reply.content === "" &&
    reply.embeds[0]?.description === description &&
    reply.components.length === components.length &&
    reply.components[0]?.components[0]?.custom_id === components[0]?.components[0]?.custom_id
  );
}

/** Discord owns the displayed revision. A successful edit survives a crash before queue cleanup. */
async function updateReply(
  rest: Rest,
  botId: string,
  item: BadgeReceipt,
  status?: BadgeStatus,
  renew?: Renew,
) {
  const route = Routes.channelMessage(item.threadId, item.replyId);
  return Result.tryPromise({
    try: async () => {
      const reply = replySchema.safeParse(await rest.get(route)).data;
      if (!reply || !sameReply(reply, botId, item)) return "foreign";
      const footer = reply.embeds[0]?.footer.text;
      if (footer === undefined && reply.content !== PENDING) return "foreign";
      if (!status) {
        // A known review can survive a temporary loss of the service route.
        if (footer !== undefined) return "retry";
        if (renew && !(await renew())) return "retry";
        await rest.patch(route, {
          body: {
            content:
              "I couldn't confirm your badge submission. Check with a Badger before trying again.",
            allowed_mentions: { parse: [] },
          },
        });
        return "retire";
      }
      const description = label(
        status,
        URL.parse(status.published ?? process.env.BADGES_URL ?? "")?.origin === previewOrigin,
      );
      const components = badgeControls(status);
      if (footer !== undefined) {
        const [id, revision, extra] = footer.split(" · v");
        if (extra !== undefined || id !== status.reviewId || !revision || !/^\d+$/u.test(revision))
          return "foreign";
        if (Number(revision) > status.version) return "stale";
        if (Number(revision) === status.version && sameContent(reply, description, components))
          return "current";
      }
      const embed = {
        description,
        footer: { text: `${status.reviewId} · v${status.version}` },
      };
      if (renew && !(await renew())) return "retry";
      await rest.patch(route, {
        body: { content: "", embeds: [embed], components, allowed_mentions: { parse: [] } },
      });
      return "current";
    },
    catch: (cause) =>
      cause instanceof DiscordAPIError && cause.code === RESTJSONErrorCodes.UnknownMessage
        ? new InvalidInput({
            subject: "badge reply",
            issues: ["Discord removed the original reply"],
          })
        : problem("edit badge reply"),
  });
}

/** Read the service after submission, including uncertain writes. A poll never resubmits artwork. */
export async function refreshBadge(
  badges: BadgeIntegration,
  rest: Rest,
  botId: string,
  item: BadgeReceipt,
  renew?: Renew,
): Promise<Result<void, KnownError>> {
  if (renew && !(await renew())) return Result.err(problem("read badge status"));
  const age = Date.now() - item.startedAt;
  if (age > RETENTION_MS) return retireBadge(badges, item);
  const status = await badges.api.status(item);
  let current: BadgeStatus | undefined;
  if (Result.isError(status)) {
    if (!UpstreamError.is(status.error) || status.error.status !== 404) return status;
  } else if (status.value.sourceMessageId === item.messageId) {
    current = status.value;
  } else {
    return retireBadge(badges, item);
  }
  // The service can finish a timed-out upload after the first status read.
  if (!current && age < 5 * 60_000) return Result.ok();
  const edited = await updateReply(rest, botId, item, current, renew);
  if (Result.isError(edited)) {
    if (InvalidInput.is(edited.error)) return retireBadge(badges, item);
    return edited;
  }
  if (
    edited.value === "retire" ||
    edited.value === "foreign" ||
    (edited.value === "current" && current?.step === "done")
  )
    return retireBadge(badges, item);
  return Result.ok();
}

/** A failed status request leaves the entry available and does not starve other threads. */
export async function pollBadges(
  badges: BadgeIntegration,
  rest: Rest,
  botId: string,
  renew?: Renew,
): Promise<Result<void, KnownError>> {
  if (renew && !(await renew())) return Result.err(problem("poll badge status"));
  const now = Date.now();
  const batch = await queue(badges, CLAIM, [now, RECHECK_MS]);
  if (Result.isError(batch)) return batch;
  const due = z.array(receipt).safeParse(batch.value);
  if (!due.success)
    return Result.err(
      new InvalidInput({ subject: "badge queue", issues: ["Invalid delivery record"] }),
    );
  const [, failures] = Result.partition(
    await Promise.all(due.data.map((item) => refreshBadge(badges, rest, botId, item, renew))),
  );
  return failures[0] ? Result.err(failures[0]) : Result.ok();
}

/** Check a bounded batch even after a gateway restart. */
export function badgeSchedule(badges: BadgeIntegration): Schedule {
  return {
    name: "badge-workshop-status",
    cron: "* * * * *",
    run: ({ client, renew }) => pollBadges(badges, client.rest, client.user.id, renew),
  };
}
