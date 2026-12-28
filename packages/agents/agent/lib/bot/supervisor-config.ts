/** @fileoverview Project only the bot's credentials into the sandbox on each reconcile tick. */
import { Result } from "better-result";

import type { AgentEnv } from "../../env.ts";
import {
  BOT_PORT_DEFAULT,
  InvalidBotSandboxConfig,
  requiredBotEnvironment,
  type BotProcessEnvironment,
  type BotSandboxCredentials,
} from "./supervisor.ts";

export interface BotSupervisionConfig {
  readonly image: string;
  readonly botEnv: BotProcessEnvironment;
  readonly credentials?: BotSandboxCredentials;
}

/** Vercel sets the project ID even for OIDC deployments. Only a token selects explicit auth. */
function credentials(
  source: AgentEnv,
): Result<BotSandboxCredentials | undefined, InvalidBotSandboxConfig> {
  const token = source.VERCEL_TOKEN;
  if (token === undefined) return Result.ok(undefined);
  const teamId = source.VERCEL_TEAM_ID;
  const projectId = source.VERCEL_PROJECT_ID;
  if (teamId === undefined || projectId === undefined) {
    return Result.err(
      new InvalidBotSandboxConfig({
        field: "credentials",
        detail: "VERCEL_TOKEN requires VERCEL_TEAM_ID and VERCEL_PROJECT_ID to be set with it",
      }),
    );
  }
  return Result.ok({ token, teamId, projectId });
}

const optionalKeys = [
  "AGENT_EXECUTION_TARGETS",
  "BADGES_URL",
  "BADGES_CHANNEL_ID",
  "BADGES_API_SECRET",
  "COMMIT_OVERFLOW_SECRET",
  "COMMIT_OVERFLOW_PREVIEW",
  "WELCOME_ENABLED",
  "SENTRY_DSN",
  "SENTRY_RELEASE",
  "SENTRY_TRACES_SAMPLE_RATE",
] as const satisfies readonly (keyof AgentEnv)[];

/** Check container settings only when the deployment runs the supervisor. */
export function botSupervisionConfig(
  source: AgentEnv,
): Result<BotSupervisionConfig, InvalidBotSandboxConfig> {
  if (source.BOT_IMAGE === undefined) {
    return Result.err(
      new InvalidBotSandboxConfig({
        field: "BOT_IMAGE",
        detail: "a digest-pinned image is required when Sandbox supervision is enabled",
      }),
    );
  }
  const explicit = credentials(source);
  if (Result.isError(explicit)) return explicit;

  const required = requiredBotEnvironment.safeParse(source);
  if (!required.success) {
    const key = required.error.issues[0]?.path[0];
    return Result.err(
      new InvalidBotSandboxConfig({
        field: "botEnv",
        detail: `${String(key)} is required when Sandbox supervision is enabled`,
      }),
    );
  }

  const optional: Record<string, string> = {};
  for (const key of optionalKeys) {
    const value = source[key];
    if (value !== undefined) optional[key] = String(value);
  }
  const config = {
    image: source.BOT_IMAGE,
    botEnv: { ...required.data, ...optional, PORT: String(BOT_PORT_DEFAULT) },
  };
  return Result.ok(
    explicit.value === undefined ? config : { ...config, credentials: explicit.value },
  );
}
