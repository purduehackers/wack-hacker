import {
  InvalidBotActiveGeneration,
  readActiveBotGeneration,
  type ActiveBotGenerationReader,
  type BotSupervisorCoordinationFailed,
} from "@repo/shared/bot/generation";
import { Result } from "better-result";

/** Use the static host only when Redis has no active bot generation. */
export async function resolveBotBaseUrl(
  redis: ActiveBotGenerationReader,
  fallback: string,
): Promise<Result<string, BotSupervisorCoordinationFailed | InvalidBotActiveGeneration>> {
  const active = await readActiveBotGeneration(redis);
  if (Result.isError(active)) return active;
  if (active.value === undefined) return Result.ok(fallback);
  if (Date.parse(active.value.expiresAt) <= Date.now()) {
    return Result.err(new InvalidBotActiveGeneration("active bot Sandbox generation has expired"));
  }
  const base = URL.parse(active.value.healthUrl);
  if (!base) return Result.err(new InvalidBotActiveGeneration("invalid health URL"));
  return Result.ok(`${base.origin}/`);
}
