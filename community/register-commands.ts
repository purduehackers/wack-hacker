/** @fileoverview Validate the community command list locally. Only --apply can change guild commands. */

import { isDeepStrictEqual } from "node:util";

import { Result } from "better-result";
import { ApplicationCommandType, REST, Routes } from "discord.js";
import { z } from "zod";

import { discordId } from "../shared/discord-ids.ts";
import { builder as badge } from "./commands/badge.ts";
import { builder as commitOverflow } from "./commands/commit-overflow.ts";
import { builder as hackNight } from "./commands/hack-night.ts";
import { builder as imageDrop } from "./commands/image-drop.ts";
import { builder as phack } from "./commands/phack.ts";
import { ping } from "./commands/ping.ts";
import { builder as privacy } from "./commands/privacy.ts";
import { DISCORD_GUILD_ID as guildId, devverId, wackHackerId } from "./core/discord/constants.ts";
import { InvalidInput } from "./core/errors.ts";

const credentials = z.object({
  DISCORD_BOT_TOKEN: z.string().trim().min(1),
  DISCORD_BOT_CLIENT_ID: z.literal([devverId, wackHackerId]),
  DISCORD_GUILD_ID: z.literal(guildId).optional(),
  CONFIRM_COMMAND_GUILD: z.literal(guildId).optional(),
});
function identity(application: string) {
  return z.looseObject({
    id: discordId,
    application_id: z.literal(application),
    guild_id: z.literal(guildId),
    name: z.string().min(1),
    type: z.int(),
  });
}

// Discord omits empty options and false flags. Permission overrides belong to guild administrators.
const bound = z
  .number()
  .optional()
  .transform((value) => value ?? "unbounded");
const option = z.object({
  name: z.string(),
  description: z.string(),
  type: z.int(),
  required: z.boolean().default(false),
  autocomplete: z.boolean().default(false),
  max_length: z.int().default(0),
  min_length: z.int().default(0),
  max_value: bound,
  min_value: bound,
  choices: z
    .array(z.object({ name: z.string(), value: z.union([z.string(), z.number()]) }))
    .default([]),
});
const commandShape = z.object({
  name: z.string(),
  type: z.literal(ApplicationCommandType.ChatInput),
  description: z.string(),
  options: z.array(option.extend({ options: z.array(option).default([]) })).default([]),
});
type Api = Pick<REST, "get" | "post" | "patch">;

function client(token: string): Api {
  return new REST({ version: "10", retries: 0 }).setToken(token);
}

/** Use the same command builders as the community bot. */
function definitions() {
  return [ping.builder, badge, commitOverflow, privacy, hackNight, imageDrop, phack].map(
    (builder) => builder.toJSON(),
  );
}

function failure(detail: string) {
  return new InvalidInput({ subject: "guild commands", issues: [detail] });
}

/** Verify the application, user and guild before accepting a list of command IDs. */
async function readCommands(api: Api, application: string) {
  const endpoint = Routes.applicationGuildCommands(application, guildId);
  const identityCheck = z.object({ id: z.literal(application) });
  const user = identityCheck.extend({ bot: z.literal(true) });
  const server = z.object({ id: z.literal(guildId) });
  if (
    !identityCheck.safeParse(await api.get(Routes.currentApplication())).success ||
    !user.safeParse(await api.get(Routes.user())).success ||
    !server.safeParse(await api.get(Routes.guild(guildId))).success
  )
    return Result.err(failure("Unexpected application, bot or guild."));
  const inventory = z.array(identity(application)).safeParse(await api.get(endpoint));
  if (!inventory.success) return Result.err(failure("Unexpected guild command metadata."));
  const existing = inventory.data.filter(
    (entry) => entry.type === ApplicationCommandType.ChatInput,
  );
  const byName = new Map(existing.map((entry) => [entry.name, entry]));
  const ids = new Set(inventory.data.map((entry) => entry.id));
  if (existing.length !== byName.size || ids.size !== inventory.data.length)
    return Result.err(failure("Duplicate guild command names or identifiers."));
  return Result.ok({ byName, ids });
}

/** A targeted edit preserves commands installed by other workflows. */
async function apply(api: Api, application: string, body: ReturnType<typeof definitions>) {
  const endpoint = Routes.applicationGuildCommands(application, guildId);
  const inventory = await readCommands(api, application);
  if (Result.isError(inventory)) return Result.err(inventory.error);
  const { byName, ids } = inventory.value;
  const changed = [];
  for (const entry of body) {
    const prior = byName.get(entry.name);
    const expected = commandShape.safeParse(entry);
    if (!expected.success) return Result.err(failure("Invalid local command."));
    if (prior && isDeepStrictEqual(commandShape.safeParse(prior).data, expected.data)) continue;
    const result = prior
      ? await api.patch(Routes.applicationGuildCommand(application, guildId, prior.id), {
          body: { description: entry.description, options: entry.options },
        })
      : await api.post(endpoint, { body: entry });
    const saved = identity(application).safeParse(result).data;
    if (
      !saved ||
      (prior ? prior.id !== saved.id : ids.has(saved.id)) ||
      !isDeepStrictEqual(commandShape.safeParse(result).data, expected.data)
    )
      return Result.err(
        failure(
          "Could not verify Discord's response for /" +
            entry.name +
            ". Check the guild before retrying.",
        ),
      );
    ids.add(saved.id);
    changed.push(entry.name);
  }
  return Result.ok(changed);
}

/** Verify all builders before accessing Discord. Errors never contain credentials or response bodies. */
export async function registerCommands(
  args: string[],
  environment: NodeJS.ProcessEnv,
  connect = client,
) {
  const body = Result.try(definitions);
  if (Result.isError(body) || !z.array(commandShape).length(7).safeParse(body.value).success)
    return Result.err(failure("Expected seven valid command definitions."));
  const names = body.value.map((entry) => entry.name);
  if (new Set(names).size !== names.length)
    return Result.err(failure("Duplicate local command names."));
  if (!args.length) return Result.ok({ names, changed: [] });
  const production = args.includes("--production");
  if (!args.includes("--apply") || args.length !== (production ? 2 : 1))
    return Result.err(
      failure("Use --apply for Wack Devver or --apply --production for Wack Hacker."),
    );
  const settings = credentials.safeParse(environment);
  const application = production ? wackHackerId : devverId;
  if (!settings.success || settings.data.DISCORD_BOT_CLIENT_ID !== application)
    return Result.err(failure("Check the target bot identity, token and guild settings."));
  const outcome = Result.flatten(
    await Result.tryPromise({
      try: () => apply(connect(settings.data.DISCORD_BOT_TOKEN), application, body.value),
      catch: () =>
        failure("Discord request failed. Inspect the community commands before retrying."),
    }),
  );
  return outcome.map((changed) => ({ names, changed }));
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const outcome = await registerCommands(args, process.env);
  if (Result.isError(outcome)) {
    console.error(outcome.error.message);
    process.exitCode = 1;
  } else {
    console.info("Validated", outcome.value.names.join(", "));
    if (args.length) console.info("Updated", outcome.value.changed.length, "guild commands.");
    else
      console.info("Dry run. Use --apply for Wack Devver or --apply --production for Wack Hacker.");
  }
}
