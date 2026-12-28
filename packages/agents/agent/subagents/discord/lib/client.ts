import { REST } from "@discordjs/rest";

import { env } from "../../../env.ts";

let cached: REST | undefined;

/** Share a single set of rate-limit buckets across Discord tools. */
export function discordRest(): REST {
  cached ??= new REST({ version: "10" }).setToken(env.DISCORD_BOT_TOKEN ?? "missing-discord-token");
  return cached;
}

export { compact, discordResponse, malformedDiscordResponse } from "./response.ts";
