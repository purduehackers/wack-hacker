/** @fileoverview Redis keys, fencing failures, and the active bot record shared by all deployments. */
import { Result, TaggedError } from "better-result";
import { z } from "zod";

import { messageOf } from "../errors.ts";
import { digestPinnedImage } from "../formats.ts";
import { stored } from "../json.ts";
import type { RedisClient } from "../redis/client.ts";

export const BOT_ACTIVE_GENERATION_KEY = "wack:bot-sandbox:active:v1";
export const BOT_SUPERVISOR_MUTEX_KEY = "wack:bot-sandbox:supervisor:v1";
export const BOT_SUPERVISOR_FENCE_KEY = "wack:bot-sandbox:fence:v1";

/** Distinguish Redis failures from invalid records and normal lease contention. */
export class BotSupervisorCoordinationFailed extends TaggedError(
  "BotSupervisorCoordinationFailed",
)<{
  operation: "acquire" | "read-active" | "renew" | "commit" | "release";
  detail: string;
  message: string;
}> {
  constructor(props: {
    operation: "acquire" | "read-active" | "renew" | "commit" | "release";
    detail: string;
  }) {
    super({
      ...props,
      message: `bot sandbox Redis ${props.operation} failed: ${props.detail}`,
    });
  }
}

/** Prevent routing or promotion when Redis reports an invalid generation. */
export class InvalidBotActiveGeneration extends TaggedError("InvalidBotActiveGeneration")<{
  detail: string;
  message: string;
}> {
  constructor(detail: string) {
    super({ detail, message: `invalid active bot sandbox generation: ${detail}` });
  }
}

const healthUrlSchema = z.string().refine((value) => {
  const url = URL.parse(value);
  return (
    url?.protocol === "https:" &&
    url.pathname === "/health" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === ""
  );
}, "expected an undecorated HTTPS /health URL");

/** Ignore unknown fields so older deployments can read newer records during promotion. */
export const activeBotGenerationSchema = z.object({
  version: z.literal(1),
  generation: z.int().positive(),
  sandboxName: z.string().trim().min(1),
  commandId: z.string().trim().min(1),
  image: digestPinnedImage,
  healthUrl: healthUrlSchema,
  activatedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  /** The supervisor replaces older sandboxes that lack an environment fingerprint. */
  envFingerprint: z.string().length(64).optional(),
});

export type ActiveBotGeneration = z.output<typeof activeBotGenerationSchema>;
export type ActiveBotGenerationReader = Pick<RedisClient, "get">;

const storedGeneration = stored(activeBotGenerationSchema);

/** Accept either raw Redis JSON or the native client's decoded value. */
export function decodeActiveBotGeneration(
  raw: unknown,
): Result<ActiveBotGeneration | undefined, InvalidBotActiveGeneration> {
  if (raw === null || raw === undefined) return Result.ok(undefined);
  const decoded = storedGeneration.safeParse(raw);
  return decoded.success
    ? Result.ok(decoded.data)
    : Result.err(new InvalidBotActiveGeneration(decoded.error.message));
}

/** Only an absent key permits a caller to fall back to a static deployment. */
export async function readActiveBotGeneration(
  redis: ActiveBotGenerationReader,
): Promise<
  Result<
    ActiveBotGeneration | undefined,
    BotSupervisorCoordinationFailed | InvalidBotActiveGeneration
  >
> {
  const raw = await Result.tryPromise({
    try: () => redis.get(BOT_ACTIVE_GENERATION_KEY),
    catch: (cause) =>
      new BotSupervisorCoordinationFailed({ operation: "read-active", detail: messageOf(cause) }),
  });
  return Result.isError(raw) ? raw : decodeActiveBotGeneration(raw.value);
}
