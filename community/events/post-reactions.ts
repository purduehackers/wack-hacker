import { Result } from "better-result";
import { RESTJSONErrorCodes } from "discord-api-types/v10";
import { DiscordAPIError } from "discord.js";

import { messageOf, Transient } from "../../shared/core/errors.ts";
import type { PostEmojiInput } from "./post-emojis.ts";

const RESERVES = {
  ship: ["🚀", "🎉", "🔥", "👏", "⭐", "🙌"],
  checkpoint: ["🔥", "👏", "✨", "🙌", "⭐", "🎉"],
};

interface ReactionTarget {
  readonly id: string;
  react(emoji: string): Promise<unknown>;
}

type Renew = () => Promise<boolean>;

/** A handoff during inference or a lost acknowledgement fences even an idempotent retry. */
async function active(renew?: Renew) {
  if (!renew) return true;
  const lease = await Result.tryPromise(renew);
  return Result.isOk(lease) && lease.value;
}

/** Retry ambiguous failures with the same emoji. Discord's reaction PUT is idempotent. */
async function addReaction(message: ReactionTarget, emoji: string, renew?: Renew) {
  const operation = "react to post";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(await active(renew)))
      return Result.err(new Transient({ operation, detail: "Writer lease unavailable" }));
    const sent = await Result.tryPromise(() => message.react(emoji));
    if (Result.isOk(sent)) return Result.ok(true);
    const cause = sent.error.cause;
    if (cause instanceof DiscordAPIError) {
      if (cause.code === RESTJSONErrorCodes.UnknownEmoji) return Result.ok(false);
      return Result.err(new Transient({ operation, detail: messageOf(cause) }));
    }
  }
  return Result.err(
    new Transient({ operation, detail: "Discord did not acknowledge the reaction" }),
  );
}

/** Add three distinct reactions, with celebrations for missing project matches. */
export async function reactToPost(
  message: ReactionTarget,
  kind: PostEmojiInput["kind"],
  select: () => Promise<readonly string[]>,
  renew?: Renew,
): Promise<Result<string[], Transient>> {
  const selected = await Result.tryPromise(select);
  if (Result.isError(selected)) console.warn("could not select reactions for " + message.id);
  const picks = selected.unwrapOr([]);
  const added: string[] = [];
  for (const emoji of new Set([...picks, ...RESERVES[kind]])) {
    const sent = await addReaction(message, emoji, renew);
    if (Result.isError(sent)) return Result.err(sent.error);
    if (sent.value) added.push(emoji);
    if (added.length === 3) return Result.ok(added);
  }
  return Result.err(
    new Transient({
      operation: "react to post",
      detail: "Insufficient accepted emojis for " + message.id,
    }),
  );
}
