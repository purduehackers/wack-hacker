/**
 * @fileoverview Match reactions on final agent replies to their sessions and turns.
 *
 * The router filters out bot reactions. The turn index contains only final
 * replies, so a miss needs no Discord fetch. Recording feedback here avoids
 * reopening the session and paying for another model call.
 */

import { Result } from "@repo/shared/result";
import type { Reporter } from "@repo/shared/result/observe";

import type { TurnMessageReader } from "../agent/turn-messages.ts";
import { defineEvent } from "../framework/events.ts";

/** Thumbs-up, red heart with the variation selector Discord sends, fire, 100, check. */
const POSITIVE_EMOJI = new Set(["👍", "❤️", "🔥", "💯", "✅"]);

/** Thumbs-down, cross mark. */
const NEGATIVE_EMOJI = new Set(["👎", "❌"]);

type Sentiment = "positive" | "negative" | "unknown";

/** Keep unfamiliar emoji in the data without guessing their sentiment. */
function sentimentOf(emoji: string): Sentiment {
  if (POSITIVE_EMOJI.has(emoji)) return "positive";
  if (NEGATIVE_EMOJI.has(emoji)) return "negative";
  return "unknown";
}

export interface ChatIndexerDeps {
  readonly turnMessages: TurnMessageReader;
  readonly reporter: Reporter;
}

/** Record each user's reaction once per reply and emoji. */
export function chatFeedback(deps: ChatIndexerDeps) {
  return defineEvent({
    name: "chat-feedback",
    kind: "reactionAdd",
    dedupKey: ({ reaction, user }) => `${reaction.message.id}:${user.id}:${reaction.emoji.name}`,
    handle: async ({ reaction, user }) => {
      const emoji = reaction.emoji.name;
      // discord.js reports a custom emoji with no name as null.
      if (emoji === null || emoji === undefined) return Result.ok(undefined);

      const turn = await deps.turnMessages.get(reaction.message.id);
      if (turn === undefined) return Result.ok(undefined);

      deps.reporter.emit({
        op: "ai.feedback",
        status: "ok",
        attributes: {
          emoji,
          sentiment: sentimentOf(emoji),
          messageId: reaction.message.id,
          userId: user.id,
          sessionId: turn.sessionId,
          eveTurnId: turn.eveTurnId,
        },
      });

      return Result.ok(undefined);
    },
  });
}
