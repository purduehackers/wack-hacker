import { messageOf, Transient } from "@repo/shared/errors";
import { Result } from "better-result";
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
async function addReaction(message: ReactionTarget, emoji: string) {
  const attempt = () => Result.tryPromise(() => message.react(emoji));
  const first = await attempt();
  if (Result.isOk(first)) return Result.ok(true);
  const cause = first.error.cause;
  if (cause instanceof DiscordAPIError && cause.code === RESTJSONErrorCodes.UnknownEmoji)
    return Result.ok(false);
  const sent = cause instanceof DiscordAPIError ? first : await attempt();
  if (Result.isOk(sent)) return Result.ok(true);
  return Result.err(
    new Transient({ operation: "react to post", detail: messageOf(sent.error.cause) }),
  );
}

/** Add three distinct reactions, with celebrations for missing project matches. */
export async function reactToPost(
  message: ReactionTarget,
  kind: PostEmojiInput["kind"],
  select: () => Promise<readonly string[]>,
): Promise<Result<string[], Transient>> {
  const selected = await Result.tryPromise(select);
  if (Result.isError(selected))
    console.warn("could not select reactions for " + message.id, messageOf(selected.error.cause));
  const picks = selected.unwrapOr([]);
  const added: string[] = [];
  for (const emoji of new Set([...picks, ...RESERVES[kind]])) {
    const sent = await addReaction(message, emoji);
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
