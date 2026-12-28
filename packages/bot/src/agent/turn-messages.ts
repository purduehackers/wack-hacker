/**
 * The paint coordinator indexes each final agent reply by Discord message ID.
 * Reaction handlers use this index to skip unrelated messages without fetching them from Discord.
 */

import { messageOf, Transient } from "@repo/shared/errors";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "better-result";
import { z } from "zod";

const TTL_SECONDS = 7 * 24 * 60 * 60;

interface TurnMessage {
  /** The durable session the reply belongs to. */
  readonly sessionId: string;
  /** Joins feedback to the exact Eve turn. */
  readonly eveTurnId: string;
  /** Only this requester or a current organizer may end the conversation. */
  readonly requesterUserId: string;
}

/** The stored entry, field for field. Anything else reads as a miss. */
const turnMessageSchema = z.object({
  sessionId: z.string(),
  eveTurnId: z.string(),
  requesterUserId: z.string(),
});

function turnMessageKey(messageId: string): string {
  return `turn-message:${messageId}`;
}

/**
 * Readers treat expired, malformed or unavailable entries as misses.
 * Writers report failures so the coordinator can track gaps in the index.
 */
export function createTurnMessageStore(redis: RedisClient) {
  return {
    get: async (messageId: string): Promise<TurnMessage | undefined> => {
      const raw = await Result.tryPromise({
        try: () => redis.get(turnMessageKey(messageId)),
        catch: (cause) =>
          new Transient({ operation: "turn-message.get", detail: messageOf(cause) }),
      });
      return turnMessageSchema.safeParse(raw.unwrapOr(undefined)).data;
    },

    record: async (messageId: string, turn: TurnMessage): Promise<Result<undefined, Transient>> =>
      Result.tryPromise({
        try: async () => {
          await redis.set(turnMessageKey(messageId), turn, { ex: TTL_SECONDS });
          return undefined;
        },
        catch: (cause) =>
          new Transient({
            operation: "turn-message.record",
            detail: messageOf(cause),
          }),
      }),
  };
}

type TurnMessageStore = ReturnType<typeof createTurnMessageStore>;
export type TurnMessageReader = Pick<TurnMessageStore, "get">;
export type TurnMessageWriter = Pick<TurnMessageStore, "record">;
