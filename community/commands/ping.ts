import { Result } from "better-result";
import { SlashCommandBuilder } from "discord.js";

import { NotFound } from "../../shared/core/errors.ts";
import type { SlashCommand } from "../framework/commands.ts";

/** Discord's epoch, the offset every snowflake timestamp is relative to. */
const DISCORD_EPOCH = 1_420_070_400_000n;

/** Measure the age of the interaction from the timestamp in its snowflake. */
function latencyFromSnowflake(id: string, now: number): Result<number, NotFound> {
  // Discord snowflakes exceed Number.MAX_SAFE_INTEGER. Shift off the low bits before conversion.
  if (!/^\d+$/.test(id)) return Result.err(new NotFound({ kind: "snowflake", id }));

  const parsed = Result.try({
    try: () => BigInt(id),
    catch: () => new NotFound({ kind: "snowflake", id }),
  });
  if (Result.isError(parsed)) return parsed;
  const raw = parsed.value;
  if (raw <= 0n) return Result.err(new NotFound({ kind: "snowflake", id }));

  return Result.ok(now - Number((raw >> 22n) + DISCORD_EPOCH));
}

export const ping = {
  builder: new SlashCommandBuilder().setName("ping").setDescription("Health check"),
  execute: async (interaction, runtime) => {
    if (runtime && !(await runtime.renew())) return Result.ok();
    const latency = latencyFromSnowflake(interaction.id, Date.now());
    const websocket = Math.round(interaction.client.ws.ping);

    const body = Result.match(latency, {
      ok: (roundTripMs) => `pong · ${roundTripMs}ms round trip, ${websocket}ms gateway`,
      err: () => `pong · ${websocket}ms gateway`,
    });

    await interaction.reply(body);
    return Result.ok(undefined);
  },
} satisfies SlashCommand;
