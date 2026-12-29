/**
 * @fileoverview Archive photos from image-drop threads and handle removal requests.
 *
 * Each drop identifies a CMS batch and optionally an event gallery.
 * The bot reacts with ✅ or ❌ to report archive status and sends a separate notice for gallery failures.
 */

import { Result } from "better-result";
import { ChannelType, type Attachment, type Message } from "discord.js";

import { messageOf, tagOf, Transient, UpstreamError } from "../../shared/core/errors.ts";
import { isOptedOut } from "../../shared/core/privacy.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";
import { guildId, organizerRole } from "../../shared/discord-members.ts";
import type { Reporter } from "../core/result/observe.ts";
import { defineEvent } from "../framework/events.ts";
import type { HackNightSettings } from "../hack.ts";
import type { CmsClient } from "../integrations/cms.ts";
import { altTextFor, hackNightDrop } from "../integrations/image-drop.ts";
import type { ImageDrop, ImageDropStore } from "../integrations/image-drop.ts";
import { photoThreadName } from "../schedules/hack-night-channel.ts";

const CHECK = "✅";
const CROSS = "❌";

/** Give each thread one gallery failure notice every 30 days. */
const ATTACH_NOTICE_TTL_SECONDS = 30 * 24 * 60 * 60;

interface PhotoMessage {
  readonly guildId: string | null;
  readonly channelId: string;
  readonly channel: {
    readonly type: ChannelType;
    readonly parentId?: string | null;
    readonly ownerId?: string | null;
    readonly name?: string | null;
    readonly createdAt?: Date | null;
  };
}

/** A matching name alone cannot turn a member's private thread into an upload source. */
function ownedGallery(message: PhotoMessage, parent: string, bot: string): boolean {
  const { channel } = message;
  return (
    message.guildId === guildId &&
    channel.type === ChannelType.PublicThread &&
    channel.parentId === parent &&
    channel.ownerId === bot
  );
}

/** Only removal can reconstruct a Friday batch. Rehearsal threads never authorize public uploads. */
export async function dropForMessage(
  store: Pick<ImageDropStore, "get">,
  message: PhotoMessage,
  parent: string,
  bot: string,
  purpose: "upload" | "remove",
): Promise<Result<ImageDrop | undefined, Transient>> {
  if (!ownedGallery(message, parent, bot)) return Result.ok(undefined);
  const recorded = await store.get(message.channelId);
  if (Result.isError(recorded) || recorded.value || purpose === "upload") return recorded;
  const { name, createdAt } = message.channel;
  if (!createdAt || name !== photoThreadName(createdAt)) return Result.ok(undefined);
  return Result.ok(hackNightDrop(createdAt));
}

interface UploadDeps extends Pick<HackNightSettings, "channelId" | "canArchive"> {
  readonly cms: CmsClient;
  readonly drops: ImageDropStore;
  readonly redis: RedisClient;
  readonly reporter: Reporter;
}

/**
 * Record each failed CMS operation separately. The message handler can succeed
 * even when an individual lookup, upload, or event attachment fails.
 */
function reportFailure(
  reporter: Reporter,
  op: "image-drop.check" | "image-drop.upload" | "image-drop.attach",
  error: unknown,
  attributes: { readonly batchId: string; readonly filename: string; readonly messageId: string },
): void {
  reporter.emit({
    op,
    status: "error",
    errorTag: tagOf(error),
    errorMessage: messageOf(error),
    attributes,
  });
}

/** A refusal means the CMS archived the photo but declined the gallery link. */
interface Filing {
  readonly outcome: "filed" | "refused" | "failed";
  readonly reason?: string;
}

/** Keep the Discord notice short and send full details to telemetry. */
function refusalReason(error: unknown): string {
  return UpstreamError.is(error) ? `the CMS answered ${error.status}` : "the gallery update failed";
}

/** Opt-out or a deleted attachment must block publication even after the download. */
async function currentPhoto(
  deps: UploadDeps,
  message: Message,
  attachment: Attachment,
  drop: ImageDrop,
) {
  const current = await Result.tryPromise(async () => {
    const fresh = await message.fetch(true);
    const file = fresh.attachments.get(attachment.id);
    const binding = await dropForMessage(
      deps.drops,
      fresh,
      deps.channelId,
      message.client.user.id,
      "upload",
    );
    return (
      Result.isOk(binding) &&
      binding.value?.source === drop.source &&
      binding.value.batchId === drop.batchId &&
      binding.value.event?.id === drop.event?.id &&
      fresh.id === message.id &&
      fresh.author.id === message.author.id &&
      !fresh.author.bot &&
      !fresh.webhookId &&
      file?.name === attachment.name &&
      file.size === attachment.size &&
      !(await isOptedOut(deps.redis, fresh.author.id))
    );
  });
  return Result.isOk(current) && current.value;
}

async function fileImage(
  deps: UploadDeps,
  drop: ImageDrop,
  message: Message,
  attachment: Attachment,
): Promise<Filing> {
  // Check each file so a replay can resume after a partial upload.
  const filename = `${message.id}-${attachment.id}-${attachment.name}`;
  const reported = { batchId: drop.batchId, filename, messageId: message.id };

  const existing = await deps.cms.hasImageForMessage(drop, message.id, filename);
  if (Result.isError(existing)) {
    reportFailure(deps.reporter, "image-drop.check", existing.error, reported);
    return { outcome: "failed" };
  }
  if (existing.value) return { outcome: "filed" };

  const authorized = () => currentPhoto(deps, message, attachment, drop);
  const uploaded = await deps.cms.uploadImage({
    authorized,
    batch: drop,
    url: attachment.url,
    alt: altTextFor(drop, filename),
    discordMessageId: message.id,
    discordUserId: message.author.id,
    filename,
    contentType: attachment.contentType ?? "image/jpeg",
  });
  if (Result.isError(uploaded)) {
    reportFailure(deps.reporter, "image-drop.upload", uploaded.error, reported);
    return { outcome: "failed" };
  }

  if (drop.event === undefined) return { outcome: "filed" };

  const attached = await deps.cms.attachImages(drop.event.id, [uploaded.value.id], authorized);
  if (!Result.isError(attached)) return { outcome: "filed" };

  // The archive already holds the photo, so the reaction stays positive.
  reportFailure(deps.reporter, "image-drop.attach", attached.error, reported);
  return { outcome: "refused", reason: refusalReason(attached.error) };
}

/**
 * A gallery failure can affect an entire night. Claim one notice per thread
 * and give editors the batch ID so they can link the photos manually.
 */
async function noticeAttachRefused(
  deps: UploadDeps,
  message: Message,
  drop: ImageDrop,
  reason: string,
): Promise<void> {
  const claimed = await Result.tryPromise(() =>
    deps.redis.set(`image-drop:attach-notice:${message.channelId}`, "1", {
      nx: true,
      ex: ATTACH_NOTICE_TTL_SECONDS,
    }),
  );
  if (Result.isError(claimed) || claimed.value !== "OK") return;
  if (!message.channel.isSendable() || !(await deps.canArchive())) return;

  await message.channel.send(
    `Heads up: these photos are archived under batch \`${drop.batchId}\`, but I could not add ` +
      `them to the event itself (${reason}). An editor can filter the media library by that ` +
      "batch and attach them in one go.",
  );
}

/** Archive images from eligible authors and react once per message. */
export function imageDropUploads(deps: UploadDeps) {
  return defineEvent({
    name: "image-drop-upload",
    kind: "message",
    dedupKey: (message) => message.id,
    handle: async (message, context) => {
      if (
        context.isBotMention ||
        message.author.bot ||
        message.webhookId ||
        message.system ||
        message.messageSnapshots.size
      )
        return Result.ok(undefined);

      const images = [...message.attachments.values()].filter(
        (attachment) => attachment.contentType?.startsWith("image/") ?? false,
      );
      if (images.length === 0) return Result.ok(undefined);

      const lookup = await dropForMessage(
        deps.drops,
        message,
        deps.channelId,
        message.client.user.id,
        "upload",
      );
      const drop = lookup.unwrapOr(undefined);
      if (drop === undefined) return Result.ok(undefined);

      // The archive is public. Check privacy before sending any files.
      if ((await isOptedOut(deps.redis, message.author.id)) || !(await deps.canArchive()))
        return Result.ok(undefined);

      let failed = 0;
      let refusal: string | undefined;
      for (const attachment of images) {
        const filing = await fileImage(deps, drop, message, attachment);
        if (filing.outcome === "failed") failed += 1;
        if (filing.outcome === "refused") refusal ??= filing.reason;
      }
      if (refusal !== undefined) await noticeAttachRefused(deps, message, drop, refusal);

      if (await context.renew()) await message.react(failed === 0 ? CHECK : CROSS);
      return Result.ok(undefined);
    },
  });
}

/** Only the author or an organizer may remove photos with a ❌ reaction. */
export function imageDropRemoval(deps: {
  readonly cms: CmsClient;
  readonly drops: ImageDropStore;
  readonly channelId: string;
  readonly canArchive: () => Promise<boolean>;
}) {
  return defineEvent({
    name: "image-drop-removal",
    kind: "reactionAdd",
    dedupKey: ({ reaction, user }) => `${reaction.message.id}:${user.id}`,
    handle: async ({ reaction, user }, context) => {
      if (reaction.emoji.name !== CROSS || user.bot) return Result.ok(undefined);

      // Fetch partial messages so we can verify the author.
      const original = reaction.message.partial
        ? await Result.tryPromise({
            try: () => reaction.message.fetch(),
            catch: (cause) =>
              new Transient({ operation: "fetch image drop message", detail: messageOf(cause) }),
          })
        : Result.ok(reaction.message);
      if (Result.isError(original)) return Result.err(original.error);
      const message = original.value;

      const lookup = await dropForMessage(
        deps.drops,
        message,
        deps.channelId,
        message.client.user.id,
        "remove",
      );
      const drop = lookup.unwrapOr(undefined);
      if (drop === undefined) return Result.ok(undefined);

      const isAuthor = message.author.id === user.id;
      if (!isAuthor) {
        const { guild } = message;
        if (!guild) return Result.ok(undefined);
        const member = await Result.tryPromise(() =>
          guild.members.fetch({ user: user.id, force: true }),
        );
        if (Result.isError(member) || !member.value.roles.cache.has(organizerRole))
          return Result.ok(undefined);
      }

      if (!(await deps.canArchive())) return Result.ok(undefined);
      const removed = await deps.cms.deleteImagesForMessage(drop, message.id);
      if (Result.isError(removed)) return Result.map(removed, () => undefined);
      if (removed.value.length === 0) return Result.ok(undefined);

      // Clear the archive checkmark even if the gallery update fails.
      if (await context.renew())
        await message.reactions.cache.get(CHECK)?.users.remove(message.client.user.id);

      // The delete response identifies exactly which gallery entries to detach.
      if (drop.event !== undefined) {
        const detached = await deps.cms.detachImages(
          drop.event.id,
          removed.value.map((image) => image.id),
        );
        if (Result.isError(detached)) return Result.map(detached, () => undefined);
      }

      return Result.ok(undefined);
    },
  });
}
