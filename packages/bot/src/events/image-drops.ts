/**
 * @fileoverview Archive photos from image-drop threads and handle removal requests.
 *
 * Each drop identifies a CMS batch and optionally an event gallery.
 * The bot reacts with ✅ or ❌ to report archive status and sends a separate notice for gallery failures.
 */

import { DISCORD_IDS, UserRole, roleAtLeast, roleFromMemberRoles } from "@repo/shared/discord";
import { messageOf, tagOf, Transient, UpstreamError } from "@repo/shared/errors";
import { isOptedOut } from "@repo/shared/privacy";
import type { RedisClient } from "@repo/shared/redis";
import type { Reporter } from "@repo/shared/result/observe";
import { Result } from "better-result";
import type { Attachment, Message } from "discord.js";

import { defineEvent } from "../framework/events.ts";
import type { CmsClient } from "../integrations/cms.ts";
import {
  altTextFor,
  HACK_NIGHT_THREAD_PREFIX,
  hackNightDrop,
  resolveDrop,
} from "../integrations/image-drop.ts";
import type { ImageDrop, ImageDropStore } from "../integrations/image-drop.ts";

const CHECK = "✅";
const CROSS = "❌";

/** Give each thread one gallery failure notice every 30 days. */
const ATTACH_NOTICE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Identify weekly photo threads by both parent channel and name. */
function isPhotoThread(message: Message): boolean {
  const { channel } = message;
  if (!channel.isThread()) return false;
  if (channel.parentId !== DISCORD_IDS.channels.HACK_NIGHT) return false;
  return channel.name.startsWith(HACK_NIGHT_THREAD_PREFIX);
}

/**
 * Only Hack Night threads can derive a batch from the date if Redis loses a record.
 * All other threads require an explicit drop record before the bot can archive images.
 */
async function dropForMessage(
  store: ImageDropStore,
  message: Message,
): Promise<Result<ImageDrop | undefined, Transient>> {
  if (!message.channel.isThread()) return Result.ok(undefined);
  if (isPhotoThread(message)) {
    const drop = await resolveDrop(store, message.channelId, hackNightDrop(message.createdAt));
    return Result.ok(drop);
  }

  return store.get(message.channelId);
}

interface UploadDeps {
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
  return UpstreamError.is(error) ? `the CMS answered ${error.status}` : messageOf(error);
}

async function fileImage(
  deps: UploadDeps,
  drop: ImageDrop,
  message: Message,
  attachment: Attachment,
): Promise<Filing> {
  // Check each file so a replay can resume after a partial upload.
  const filename = `${message.id}-${attachment.name}`;
  const reported = { batchId: drop.batchId, filename, messageId: message.id };

  const existing = await deps.cms.hasImageForMessage(drop, message.id, filename);
  if (Result.isError(existing)) {
    reportFailure(deps.reporter, "image-drop.check", existing.error, reported);
    return { outcome: "failed" };
  }
  if (existing.value) return { outcome: "filed" };

  const uploaded = await deps.cms.uploadImage({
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

  const attached = await deps.cms.attachImages(drop.event.id, [uploaded.value.id]);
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
  if (!message.channel.isSendable()) return;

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
      if (context.isBotMention) return Result.ok(undefined);

      const images = [...message.attachments.values()].filter(
        (attachment) => attachment.contentType?.startsWith("image/") ?? false,
      );
      if (images.length === 0) return Result.ok(undefined);

      const lookup = await dropForMessage(deps.drops, message);
      const drop = lookup.unwrapOr(undefined);
      if (drop === undefined) return Result.ok(undefined);

      // The archive is public. Check privacy before sending any files.
      if (await isOptedOut(deps.redis, message.author.id)) return Result.ok(undefined);

      let failed = 0;
      let refusal: string | undefined;
      for (const attachment of images) {
        const filing = await fileImage(deps, drop, message, attachment);
        if (filing.outcome === "failed") failed += 1;
        if (filing.outcome === "refused") refusal ??= filing.reason;
      }
      if (refusal !== undefined) await noticeAttachRefused(deps, message, drop, refusal);

      await message.react(failed === 0 ? CHECK : CROSS);
      return Result.ok(undefined);
    },
  });
}

/** Only the author or an organizer may remove photos with a ❌ reaction. */
export function imageDropRemoval(deps: {
  readonly cms: CmsClient;
  readonly drops: ImageDropStore;
}) {
  return defineEvent({
    name: "image-drop-removal",
    kind: "reactionAdd",
    dedupKey: ({ reaction, user }) => `${reaction.message.id}:${user.id}`,
    handle: async ({ reaction, user }) => {
      if (reaction.emoji.name !== CROSS) return Result.ok(undefined);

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

      const lookup = await dropForMessage(deps.drops, message);
      const drop = lookup.unwrapOr(undefined);
      if (drop === undefined) return Result.ok(undefined);

      const isAuthor = message.author.id === user.id;
      if (!isAuthor) {
        const { guild } = message;
        if (!guild) return Result.ok(undefined);
        const member = await Result.tryPromise(() => guild.members.fetch(user.id));
        if (Result.isError(member)) return Result.ok(undefined);
        const role = roleFromMemberRoles([...member.value.roles.cache.keys()]);
        if (!roleAtLeast(role, UserRole.Organizer)) return Result.ok(undefined);
      }

      const removed = await deps.cms.deleteImagesForMessage(drop, message.id);
      if (Result.isError(removed)) return Result.map(removed, () => undefined);
      if (removed.value.length === 0) return Result.ok(undefined);

      // Clear the archive checkmark even if the gallery update fails.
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
