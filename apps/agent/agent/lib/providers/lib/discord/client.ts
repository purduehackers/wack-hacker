/** @fileoverview Commit Overflow requires Discord message snapshots and reaction membership. */

import { REST } from "@discordjs/rest";

let cached: REST | undefined;

/** Share rate limits across the few routes absent from the MCP. */
export function discordRest() {
  cached ??= new REST({ version: "10", retries: 0 }).setToken(process.env.DISCORD_BOT_TOKEN ?? "");
  return cached;
}
