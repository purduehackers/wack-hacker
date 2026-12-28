/** @fileoverview Explicit guild command registration. Never runs during bot startup. */
import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { badgeEnvironment } from "@repo/shared/env/badges";
import { httpStatusOf, InvalidInput, messageOf, UpstreamError } from "@repo/shared/errors";
import { discordSnowflake } from "@repo/shared/formats";
import { Result } from "better-result";
import { REST, Routes } from "discord.js";
import type { RESTPostAPIChatInputApplicationCommandsJSONBody } from "discord.js";
import { z } from "zod";

import { builder as badge } from "../src/commands/badge.ts";
import { builder as commitOverflow } from "../src/commands/commit-overflow.ts";
import { builder as hackNight } from "../src/commands/hack-night.ts";
import { builder as imageDrop } from "../src/commands/image-drop.ts";
import { builder as phack } from "../src/commands/phack.ts";
import { ping } from "../src/commands/ping.ts";
import { builder as privacy } from "../src/commands/privacy.ts";

/** GitHub Actions passes absent repository variables as empty strings. */
function optionalVariable(value: unknown) {
  return value || undefined;
}

const settings = z.object({
  CONFIRM_COMMAND_GUILD: z.literal(DISCORD_GUILD_ID),
  DISCORD_BOT_TOKEN: z.string().min(1),
  DISCORD_BOT_CLIENT_ID: discordSnowflake,
  REGISTER_COMMIT_OVERFLOW: z.string().optional(),
  BADGES_URL: z.preprocess(optionalVariable, badgeEnvironment.BADGES_URL),
  BADGES_CHANNEL_ID: z.preprocess(optionalVariable, badgeEnvironment.BADGES_CHANNEL_ID),
});

type Probe = (url: URL, options: RequestInit) => Promise<Response>;
type Commands = readonly RESTPostAPIChatInputApplicationCommandsJSONBody[];

async function verifyWorkshop(origin: string, channelId: string, request: Probe) {
  const capability = z.object({
    version: z.literal(2),
    workshop: z.literal(true),
    channelId: z.literal(channelId),
    guildId: z.literal(DISCORD_GUILD_ID),
  });
  const unavailable = (status: number) =>
    new UpstreamError({
      service: "Badges",
      status,
      detail:
        "Could not verify workshop support for this guild and channel. Discord commands are unchanged.",
    });
  return Result.flatten(
    await Result.tryPromise({
      try: async () => {
        const response = await request(new URL("/badges/ready", origin), {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          cache: "no-store",
        });
        if (response.status !== 200 || !capability.safeParse(await response.json()).success) {
          return Result.err(unavailable(response.status));
        }
        return Result.ok();
      },
      catch: () => unavailable(0),
    }),
  );
}

async function overwrite(token: string, applicationId: string, body: Commands) {
  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(Routes.applicationGuildCommands(applicationId, DISCORD_GUILD_ID), { body });
}

/** Discord replaces the full command set. A failed readiness check must preserve the prior set. */
export async function registerCommands(
  environment: NodeJS.ProcessEnv,
  request: Probe,
  write: typeof overwrite,
): Promise<Result<number, UpstreamError | InvalidInput>> {
  const parsed = settings.safeParse(environment);
  if (!parsed.success) {
    return Result.err(
      new InvalidInput({
        subject: "command registration",
        issues: parsed.error.issues.map((issue) => issue.path.join(".")),
      }),
    );
  }
  const {
    BADGES_URL,
    BADGES_CHANNEL_ID,
    REGISTER_COMMIT_OVERFLOW,
    DISCORD_BOT_TOKEN,
    DISCORD_BOT_CLIENT_ID,
  } = parsed.data;
  if (BADGES_URL) {
    const verified = await verifyWorkshop(BADGES_URL, BADGES_CHANNEL_ID, request);
    if (Result.isError(verified)) return verified;
  }
  const body = [
    ping.builder.toJSON(),
    ...(BADGES_URL ? [badge.toJSON()] : []),
    ...(REGISTER_COMMIT_OVERFLOW === "true" ? [commitOverflow.toJSON()] : []),
    privacy.toJSON(),
    hackNight.toJSON(),
    imageDrop.toJSON(),
    phack.toJSON(),
  ];
  return Result.tryPromise({
    try: async () => {
      await write(DISCORD_BOT_TOKEN, DISCORD_BOT_CLIENT_ID, body);
      return body.length;
    },
    catch: (cause) =>
      new UpstreamError({
        service: "discord",
        status: httpStatusOf(cause) ?? 0,
        detail: "Could not register guild commands",
      }),
  });
}

if (import.meta.main) {
  const outcome = await registerCommands(process.env, fetch, overwrite);
  if (Result.isError(outcome)) {
    console.error(`command registration failed: ${messageOf(outcome.error)}`);
    process.exitCode = 1;
  } else {
    console.info(`registered ${outcome.value} command(s) to guild ${DISCORD_GUILD_ID}`);
  }
}
