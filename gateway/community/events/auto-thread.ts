/**
 * @fileoverview Check posts in #ship and #checkpoints before opening discussion threads.
 *
 * Both channels require a URL or attachment. Ships also need six words about the work.
 * Only a dedicated production channel removes invalid posts. Pilot posts stay in place.
 * Valid posts get a thread. WACKY members get a reply even if reaction selection fails.
 */

import { Result } from "better-result";
import type { Message } from "discord.js";

import { DISCORD_IDS, DISCORD_GUILD_ID } from "../core/discord/index.ts";
import { messageOf, Transient } from "../core/errors.ts";
import { defineEvent } from "../framework/events.ts";
import { postContent } from "../utils/post-content.ts";
import { shipPostIssue } from "../utils/ship-post.ts";
import type { ShipPostIssue } from "../utils/ship-post.ts";
import { loadPostImages } from "./post-emoji-images.ts";
import { selectPostEmojis } from "./post-emojis.ts";
import { reactToPost } from "./post-reactions.ts";

const URL_PATTERN = /https?:\/\/\S+/i;

const CHECKPOINT_RESPONSES = [
  "Great checkpoint! :D",
  "Nice progress! :D",
  "Awesome update! :D",
  "Yay thanks for sharing! :D",
  "Yippie!! Keep it up! :D",
  "Who up checking they point?",
] as const;

const SHIP_RESPONSES = [
  "Congrats on shipping! :D",
  "You shipped it! :D",
  "That's a wrap! :D",
  "Yay thanks for sharing! :D",
  "Yippie!! Great work! :D",
  "Launched and loved! :D",
  "Woohoo, it's live now! :D",
  "Done and dusted! :D",
  "High-five on the ship! :D",
  "Boom, nice ship! :D",
] as const;

/** Archive the thread after three days of inactivity. Discord expects minutes. */
const AUTO_ARCHIVE_MINUTES = 4_320;

/** Reserve space for the author in Discord's 100-character thread name. */
const THREAD_TITLE_CHARS = 54;

/** Check snapshots too. Discord keeps forwarded URLs and attachments there. */
function showsWork(message: Message): boolean {
  if (URL_PATTERN.test(message.content)) return true;
  if (message.attachments.size > 0) return true;

  for (const snapshot of message.messageSnapshots.values()) {
    if (snapshot.content !== undefined && URL_PATTERN.test(snapshot.content)) return true;
    if (snapshot.attachments.size > 0) return true;
  }

  return false;
}

type PostIssue = "missing-evidence" | ShipPostIssue;

const REMOVAL_DETAILS = {
  "missing-evidence": {
    reason: "It needs an attachment or URL so people can see your work.",
    fix: "If you meant to ship or post a checkpoint, add an attachment or URL when you repost.",
  },
  "attachment-only": {
    reason: "An attachment alone does not explain what you shipped.",
    fix: "Repost your attachments with at least six words about what you made or changed. You'll need to attach the files again.",
  },
  "short-explanation": {
    reason: "Your ship explanation needs more than five words.",
    fix: "Repost with at least six words about what you made or changed. URLs do not count as words.",
  },
};

function removalNotice(channelId: string, content: string, issue: PostIssue): string {
  const { reason, fix } = REMOVAL_DETAILS[issue];
  const savedText =
    content.trim() === ""
      ? ""
      : `I saved your text for you! \u{1F643}\u{200D}\u{2195}\u{FE0F}\n\n\`\`\`${content}\`\`\`\n\n`;
  return (
    `Hey there, I removed your post in <#${channelId}>. ${reason}\n\n` +
    savedText +
    `- If you meant to reply to someone, send your message in the corresponding thread!\n` +
    `- ${fix}\n\n` +
    `Cheers! ^•^`
  );
}

interface Rooms {
  readonly ship: string | undefined;
  readonly checkpoint: string | undefined;
}

/** Pilot rooms can host both workflows without treating ordinary chat as a submission. */
export function submission(rooms: Rooms, id: string, content: string) {
  if (rooms.ship === id && DISCORD_IDS.channels.SHIP === id) return "ship";
  if (rooms.checkpoint === id && DISCORD_IDS.channels.CHECKPOINTS === id) return "checkpoint";
  if (rooms.ship === id && /^#ship(?:\s|$)/iu.test(content)) return "ship";
  if (rooms.checkpoint === id && /^#checkpoints(?:\s|$)/iu.test(content)) return "checkpoint";
  return "other";
}

function descriptionOf(message: Message) {
  return postContent(message).replace(/^#(?:ship|checkpoints)(?:\s|$)/iu, "");
}

/** A post that fails validation must never reach the dashboard before deletion. */
export function submissionState(
  message: Message,
  kind: "ship" | "checkpoint",
): PostIssue | "valid" {
  if (!showsWork(message)) return "missing-evidence";
  return kind === "ship" ? (shipPostIssue(descriptionOf(message)) ?? "valid") : "valid";
}

/** Recheck before deletion. A member can edit a post while the handler waits for Discord. */
async function correct(message: Message, issue: PostIssue, renew: () => Promise<boolean>) {
  return Result.tryPromise({
    try: async () => {
      const post = await message.fetch(true);
      if (
        post.editedTimestamp ||
        post.id !== message.id ||
        post.guildId !== DISCORD_GUILD_ID ||
        post.author.id !== message.author.id ||
        post.channelId !== message.channelId ||
        post.system ||
        post.webhookId ||
        post.author.bot ||
        !(await renew())
      )
        return;
      if (
        post.channelId !== DISCORD_IDS.channels.SHIP &&
        post.channelId !== DISCORD_IDS.channels.CHECKPOINTS
      ) {
        await post.reply({
          content: REMOVAL_DETAILS[issue].reason,
          allowedMentions: { parse: [], repliedUser: false },
          nonce: post.id,
          enforceNonce: true,
        });
        return;
      }
      await post.delete();
      if (!(await renew())) return;
      const text = postContent(post);
      const long = text.length > 1200;
      const notice = await Result.tryPromise(() =>
        post.author.send({
          content: removalNotice(post.channelId, long ? "" : text, issue),
          allowedMentions: { parse: [] },
          files: long ? [{ name: "original-post.txt", attachment: Buffer.from(text) }] : [],
        }),
      );
      if (Result.isError(notice)) console.warn("Could not send the private removal notice.");
    },
    catch: (cause) =>
      new Transient({
        operation: "respond to invalid submission",
        detail: messageOf(cause),
      }),
  });
}

/** Each source can own at most one thread, even after a Discord replay. */
export function autoThread(rooms: Rooms, select = selectPostEmojis) {
  return defineEvent({
    name: "auto-thread",
    kind: "message",
    dedupKey: (message) => message.id,
    handle: async (message, context) => {
      const kind = submission(rooms, message.channelId, message.content);
      if (
        kind === "other" ||
        message.guildId !== DISCORD_GUILD_ID ||
        message.system ||
        message.author.bot ||
        message.webhookId ||
        message.hasThread
      )
        return Result.ok(undefined);
      const text = descriptionOf(message);
      const issue = submissionState(message, kind);
      if (issue !== "valid" && !context.isBotMention) return correct(message, issue, context.renew);

      if (!(await context.renew())) return Result.ok(undefined);
      const reactions = reactToPost(
        message,
        kind,
        async () => select({ text, kind, images: await loadPostImages(message) }),
        context.renew,
      );
      // The mention handler owns the conversation thread.
      if (context.isBotMention) return (await reactions).map(() => undefined);
      const nickname = message.member?.displayName ?? message.author.username;
      const title = (text.trim() || kind).replace(/\s+/gu, " ").slice(0, THREAD_TITLE_CHARS);
      const [thread, added] = await Promise.all([
        Result.tryPromise({
          try: () =>
            message.startThread({
              name: (nickname + " - " + title).slice(0, 100),
              autoArchiveDuration: AUTO_ARCHIVE_MINUTES,
            }),
          catch: (cause) =>
            new Transient({ operation: "auto-thread message", detail: messageOf(cause) }),
        }),
        reactions,
      ]);
      if (Result.isError(thread)) return Result.err(thread.error);
      if (message.member?.roles.cache.has(DISCORD_IDS.roles.WACKY)) {
        const options = kind === "ship" ? SHIP_RESPONSES : CHECKPOINT_RESPONSES;
        const reply = options[Math.floor(Math.random() * options.length)];
        if (reply !== undefined && (await context.renew())) {
          const sent = await Result.tryPromise({
            try: () =>
              thread.value.send({
                content: [reply, ...added.unwrapOr([])].join(" "),
                allowedMentions: { parse: [] },
                nonce: message.id,
                enforceNonce: true,
              }),
            catch: (cause) =>
              new Transient({ operation: "celebrate post", detail: messageOf(cause) }),
          });
          if (Result.isError(sent)) return Result.err(sent.error);
        }
      }
      return added.map(() => undefined);
    },
  });
}
