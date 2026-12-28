/**
 * @fileoverview Check posts in #ship and #checkpoints before opening discussion threads.
 *
 * Both channels require a URL or attachment. Ships also need six words about the work.
 * The bot deletes invalid posts before it tries to DM the author a copy.
 * Valid posts get a thread. WACKY members get a reply even if reaction selection fails.
 */

import { DISCORD_IDS } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { Result } from "better-result";
import type { Message } from "discord.js";

import { defineEvent } from "../framework/events.ts";
import { postContent } from "../utils/post-content.ts";
import { shipPostIssue } from "../utils/ship-post.ts";
import type { ShipPostIssue } from "../utils/ship-post.ts";
import { loadPostImages } from "./post-emoji-images.ts";
import { selectPostEmojis } from "./post-emojis.ts";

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

const WATCHED_CHANNELS: readonly string[] = [
  DISCORD_IDS.channels.SHIP,
  DISCORD_IDS.channels.CHECKPOINTS,
];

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

export const autoThread = defineEvent({
  name: "auto-thread",
  kind: "message",
  /** A gateway resume can replay a message. Delete it or start its thread only once. */
  dedupKey: (message) => message.id,
  handle: async (message, context) => {
    if (context.isBotMention) return Result.ok(undefined);
    if (!WATCHED_CHANNELS.includes(message.channelId)) return Result.ok(undefined);

    const postText = postContent(message);
    let issue: PostIssue | undefined;
    if (!showsWork(message)) issue = "missing-evidence";
    else if (message.channelId === DISCORD_IDS.channels.SHIP) issue = shipPostIssue(postText);

    if (issue !== undefined) {
      return Result.tryPromise({
        try: async () => {
          const author = message.author;
          await message.delete();

          // Best effort. A closed DM must not leave the post standing.
          const notice = await Result.tryPromise(() =>
            author.send(removalNotice(message.channelId, postText, issue)),
          );
          if (Result.isError(notice))
            console.warn(`could not DM ${author.id} about removed post`, notice.error.cause);
          return undefined;
        },
        catch: (cause) =>
          new Transient({
            operation: "remove non-compliant message",
            detail: messageOf(cause),
          }),
      });
    }

    return Result.tryPromise({
      try: async () => {
        const nickname = message.member?.displayName ?? message.author.username;
        const thread = await message.startThread({
          name: `${nickname} - ${message.content.slice(0, THREAD_TITLE_CHARS)}`,
          autoArchiveDuration: AUTO_ARCHIVE_MINUTES,
        });

        const selection = await Result.tryPromise(async () =>
          selectPostEmojis({
            text: postText,
            kind: message.channelId === DISCORD_IDS.channels.SHIP ? "ship" : "checkpoint",
            images: await loadPostImages(message),
          }),
        );
        if (Result.isError(selection))
          console.warn(
            `could not select reactions for ${message.id}`,
            messageOf(selection.error.cause),
          );
        const reactions = selection.unwrapOr([]);
        // A failed reaction must not block later reactions or the WACKY reply.
        for (const emoji of reactions) {
          const sent = await Result.tryPromise(() => message.react(emoji));
          if (Result.isError(sent))
            console.warn(`could not react to ${message.id} with ${emoji}`, sent.error.cause);
        }

        if (message.member?.roles.cache.has(DISCORD_IDS.roles.WACKY)) {
          const responseOptions =
            message.channelId === DISCORD_IDS.channels.SHIP ? SHIP_RESPONSES : CHECKPOINT_RESPONSES;
          const chosenReply = responseOptions[Math.floor(Math.random() * responseOptions.length)];
          if (chosenReply !== undefined) await thread.send([chosenReply, ...reactions].join(" "));
        }
        return undefined;
      },
      catch: (cause) =>
        new Transient({
          operation: "auto-thread message",
          detail: messageOf(cause),
        }),
    });
  },
});
