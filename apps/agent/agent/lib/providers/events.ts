/** @fileoverview The agent changes the live Hack Night room, dashboard and gallery as one requested operation. */

import { discordId, includesChannel } from "@wack/discord/ids.ts";
import { DISCORD_IDS, DISCORD_GUILD_ID } from "@wack/discord/index.ts";
import { createCmsClient, isEventSlug, MediaSource, type CmsEvent } from "@wack/events/cms.ts";
import { fridayOfWeek } from "@wack/events/dates.ts";
import {
  createImageDropStore,
  generateEventSlug,
  HACK_NIGHT_THREAD_PREFIX,
} from "@wack/events/image-drop.ts";
import { Result, type InferOk } from "better-result";
import { Routes, ChannelType } from "discord-api-types/v10";
import type { ToolContext } from "eve/tools";
import { z } from "zod";

import { recheckCapability } from "../../../lib/access.ts";
import { policySettings } from "../../../lib/policy.ts";
import { createDashboardWriter } from "./dashboard.ts";
import { discordRest } from "./lib/discord/client.ts";
import { defineDomainTool } from "./lib/policy/domain-tools.ts";
import { getRedis } from "./redis.ts";

const DEFAULT_EMOJI = "🌙";
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

function isSingleEmoji(value: string): boolean {
  return /^(?:\p{RGI_Emoji}|\p{Extended_Pictographic}\uFE0F?)$/v.test(value);
}

/** Strip whole emoji sequences so flags and joined emoji leave no invisible suffix. */
function withEmojiPrefix(currentName: string, emoji: string): string {
  const first = graphemes.segment(currentName)[Symbol.iterator]().next().value?.segment;
  const suffix = first && isSingleEmoji(first) ? currentName.slice(first.length) : currentName;
  return emoji + suffix;
}

const channelId = DISCORD_IDS.channels.HACK_NIGHT;
const room = z.object({
  id: z.literal(channelId),
  type: z.literal(ChannelType.GuildText),
  guild_id: z.literal(DISCORD_GUILD_ID),
  name: z.string(),
});
const thread = z.object({
  id: discordId,
  type: z.literal(ChannelType.PublicThread),
  parent_id: z.literal(channelId),
  guild_id: z.literal(DISCORD_GUILD_ID),
  owner_id: discordId,
});
const slug = z.string().trim().toLowerCase().refine(isEventSlug);
const access = { risk: "write", confirm: "self" } as const;
const requires = ["DISCORD_BOT_TOKEN", "DISCORD_BOT_CLIENT_ID", "REDIS_URL"];
const failed = {
  error:
    "I couldn't verify the Hack Night change. Check the room, dashboard and gallery before retrying.",
};

function context(ctx: ToolContext) {
  const auth = ctx.session.auth.current;
  const config = policySettings.safeParse(process.env).data;
  const bot = process.env.DISCORD_BOT_CLIENT_ID;
  if (
    !auth ||
    !bot ||
    !config ||
    !includesChannel(config.DISCORD_CHANNEL_IDS, channelId) ||
    config.ORGANIZER_CHANNEL_IDS.includes(channelId)
  )
    return Result.err(failed);
  const renew = async () =>
    !ctx.abortSignal.aborted && recheckCapability(auth, "organization.write");
  const rest = discordRest();
  const apiKey = process.env.PAYLOAD_CMS_API_KEY;
  const cms = apiKey ? createCmsClient({ apiKey, renew }) : undefined;
  return Result.ok({ bot, rest, renew, cms, drops: createImageDropStore(getRedis()) });
}
type Context = InferOk<ReturnType<typeof context>>;

async function published(c: Context, event: string) {
  if (!c.cms || !(await c.renew())) return Result.err(failed);
  const found = await c.cms.findEventBySlug(event);
  return found.isOk() && found.value?.published && found.value.slug === event
    ? Result.ok(found.value)
    : Result.err(failed);
}

const photoThread = thread.extend({
  name: z.string().startsWith(HACK_NIGHT_THREAD_PREFIX),
  thread_metadata: z.object({ archived: z.literal(false), locked: z.literal(false) }),
});
async function prepare(c: Context, slugValue: string) {
  const event = await published(c, slugValue);
  if (event.isErr()) return Result.err(failed);
  const batchId = generateEventSlug(fridayOfWeek(new Date()));
  const current = z
    .object({ threads: z.array(z.looseObject({ id: discordId })) })
    .safeParse(await c.rest.get(Routes.guildActiveThreads(DISCORD_GUILD_ID))).data;
  if (!current) return Result.err(failed);
  const matches = current.threads
    .map((x) => photoThread.safeParse(x).data)
    .filter(
      (t) =>
        t &&
        t.owner_id === c.bot &&
        generateEventSlug(new Date(Math.floor(Number(t.id) / 4_194_304) + 1_420_070_400_000)) ===
          batchId,
    );
  const [active] = matches;
  if (!active || matches.length !== 1) return Result.err(failed);
  const saved = await c.drops.get(active.id);
  if (
    saved.isErr() ||
    saved.value?.batchId !== batchId ||
    saved.value.source !== MediaSource.HackNight ||
    (saved.value.event && saved.value.event.id !== event.value.id)
  )
    return Result.err(failed);
  return Result.ok({
    id: active.id,
    drop: { ...saved.value, label: event.value.name, event: event.value },
  });
}
async function link(c: Context, tonight: InferOk<Awaited<ReturnType<typeof prepare>>>) {
  const { id, drop } = tonight;
  if (!c.cms || !(await c.renew()) || (await c.drops.set(id, drop)).isErr()) return false;
  const images = await c.cms.listImages(drop);
  if (images.isErr()) return false;
  return (
    !images.value.length ||
    (
      await c.cms.attachImages(
        drop.event.id,
        images.value.map((file) => file.id),
        c.renew,
      )
    ).isOk()
  );
}

async function rename(c: Context, emoji: string) {
  const path = Routes.channel(channelId);
  const current = room.safeParse(await c.rest.get(path)).data;
  if (!current) return Result.err(failed);
  const name = withEmojiPrefix(current.name, emoji);
  if (name === current.name) return Result.ok(name);
  if (!(await c.renew())) return Result.err(failed);
  const update = await Result.tryPromise(() => c.rest.patch(path, { body: { name } }));
  const actual = room.safeParse(update.isOk() ? update.value : await c.rest.get(path)).data;
  return actual?.name === name ? Result.ok(name) : Result.err(failed);
}
export const hackNight = defineDomainTool({
  description:
    "Start Hack Night with an emoji and dashboard version. Optionally link this Friday's photo thread and earlier images to a published CMS event by slug. Reset restores the moon prefix.",
  input: z.union([
    z.strictObject({ action: z.literal("reset") }),
    z.strictObject({
      action: z.literal("start"),
      emoji: z.string().refine(isSingleEmoji),
      version: z
        .string()
        .max(64)
        .regex(/^v?\d+\.\d+(?:\.\d+)?(?:-[\dA-Za-z]+(?:[.-][\dA-Za-z]+)*)?$/u),
      event: slug.optional(),
    }),
  ]),
  access,
  requires,
  async execute(input, ctx) {
    const connection = context(ctx);
    if (connection.isErr()) return failed;
    const c = connection.value;
    if (!(await c.renew())) return failed;
    const start = input.action === "start";
    const tonight = start && input.event ? await prepare(c, input.event) : undefined;
    if (tonight && tonight.isErr())
      return {
        error:
          "I need a published event and exactly one matching Friday photo thread. Nothing changed.",
      };
    const writer = start
      ? createDashboardWriter({
          connectionString: process.env.DASHBOARD_GLOBAL_CONFIG ?? "",
          vercelToken: process.env.VERCEL_API_TOKEN ?? "",
          renew: c.renew,
        })
      : undefined;
    if (start && (!process.env.VERCEL_API_TOKEN || !writer?.isOk()))
      return { error: "Dashboard unavailable. The room is unchanged." };
    const renamed = await rename(c, start ? input.emoji : DEFAULT_EMOJI);
    if (renamed.isErr()) return failed;
    if (
      start &&
      writer?.isOk() &&
      (await writer.value.setVersion(input.version.replace(/^v/u, ""), c.renew)).isErr()
    )
      return { error: "The room prefix is set, but the dashboard update is unconfirmed." };
    if (tonight && !(await link(c, tonight.value)))
      return {
        error: "Room and version updated. The photo link or gallery update is unconfirmed.",
      };
    return {
      ok: true,
      channelId,
      name: renamed.value,
      ...(tonight && { threadId: tonight.value.id }),
    };
  },
});

async function openDrop(c: Context, event: CmsEvent, nonce: string) {
  const { rest, bot, renew, drops } = c;
  if (!room.safeParse(await rest.get(Routes.channel(channelId))).success) return failed;
  if (!(await renew())) return failed;
  const title = event.name.slice(0, 200);
  const message = z.object({
    id: discordId,
    channel_id: z.literal(channelId),
    author: z.object({ id: z.literal(bot) }),
  });
  const post = message.safeParse(
    await rest.post(Routes.channelMessages(channelId), {
      body: {
        content:
          "📸 **Image drop for " +
          title +
          "**\n\nPost photos in this thread to add them to the event gallery. React ❌ on your own post to remove a photo.",
        allowed_mentions: { parse: [] },
        nonce,
        enforce_nonce: true,
      },
    }),
  ).data;
  if (!post || !(await renew())) return failed;
  const opened = thread.safeParse(
    await rest.post(Routes.threads(channelId, post.id), {
      body: { name: ("Image Drop — " + title).slice(0, 100), auto_archive_duration: 10_080 },
    }),
  ).data;
  if (!opened || opened.id !== post.id || opened.owner_id !== bot || !(await renew()))
    return failed;
  const stored = await drops.set(opened.id, {
    batchId: event.slug,
    source: MediaSource.Drop,
    label: event.name,
    event,
  });
  if (stored.isErr()) {
    const prior = await drops.get(opened.id);
    if (
      prior.isErr() ||
      prior.value?.event?.id !== event.id ||
      prior.value.batchId !== event.slug ||
      prior.value.source !== MediaSource.Drop
    ) {
      if (await renew())
        await rest.patch(Routes.channelMessage(channelId, post.id), {
          body: {
            content: "Photo uploads are unconfirmed. Please wait for an organizer before posting.",
          },
        });
      return { error: "Thread opened but gallery link unconfirmed.", threadId: opened.id };
    }
  }
  return { ok: true, threadId: opened.id, channelId, event: event.slug };
}
export const imageDrop = defineDomainTool({
  description:
    "Open a public photo submission thread in Hack Night and connect it to a published CMS event by slug.",
  input: z.strictObject({ event: slug }),
  access,
  requires: [...requires, "PAYLOAD_CMS_API_KEY"],
  async execute({ event }, ctx) {
    const connection = context(ctx);
    if (connection.isErr()) return failed;
    const c = connection.value;
    const nonce = discordId.safeParse(ctx.session.turn.metadata?.source).data;
    if (!nonce) return failed;
    const found = await published(c, event);
    return found.isOk()
      ? openDrop(c, found.value, nonce)
      : { error: "I couldn't verify a published event with that slug." };
  },
});
