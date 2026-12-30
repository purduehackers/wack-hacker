/** @fileoverview Calendar and history share the same Discord identity as organizer tools. */

import { discordId } from "@wack/discord/ids.ts";
import { defineDynamic } from "eve/connections";

import { wireNull } from "../../lib/wire.ts";
import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) => {
  const { session } = ctx;
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (
    session.parent ||
    session.schedule ||
    !token ||
    !discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID).success
  )
    return wireNull;
  const server = {
    url: "https://discord.purduehackers.com/mcp",
    headers: { "X-Discord-Token": token },
  };
  return connection(ctx, "discord", {
    ...server,
    description:
      "Purdue Hackers Discord. Use guild_id 772576325897945119. Search messages by channel. Only sources visible to the reply audience can be quoted.",
  });
});
