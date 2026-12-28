import { messageOf } from "@repo/shared/errors";
import { RESTJSONErrorCodes } from "discord-api-types/v10";
import { DiscordAPIError } from "discord.js";

import type { PostEmojiInput } from "./post-emojis.ts";

const RESERVES = {
  ship: ["🚀", "🎉", "🔥", "👏", "⭐", "🙌"],
  checkpoint: ["🔥", "👏", "✨", "🙌", "⭐", "🎉"],
};

interface ReactionTarget {
  readonly id: string;
  react(emoji: string): Promise<unknown>;
}

/** Retry ambiguous failures with the same emoji. Discord's reaction PUT is idempotent. */
async function addReaction(message: ReactionTarget, emoji: string): Promise<boolean> {
  try {
    await message.react(emoji);
  } catch (cause) {
    if (cause instanceof DiscordAPIError) {
      // Unknown Emoji is specific to this candidate. Other Discord API errors
      // (deleted message, permissions, reaction limit) affect every candidate.
      if (cause.code === RESTJSONErrorCodes.UnknownEmoji) return false;
      throw cause;
    }
    await message.react(emoji);
  }
  return true;
}

export async function reactToPost(
  message: ReactionTarget,
  kind: PostEmojiInput["kind"],
  select: () => Promise<readonly string[]>,
): Promise<readonly string[]> {
  let picks: readonly string[] = [];
  try {
    picks = await select();
  } catch (cause) {
    console.warn(`could not select reactions for ${message.id}`, messageOf(cause));
  }

  const added: string[] = [];
  for (const emoji of new Set([...picks, ...RESERVES[kind]])) {
    if (await addReaction(message, emoji)) added.push(emoji);
    if (added.length === 3) return added;
  }
  throw new Error(`Only added ${added.length} reactions to ${message.id}`);
}
