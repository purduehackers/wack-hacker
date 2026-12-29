/** @fileoverview Public rooms only receive the next guild-wide Hack Night. */
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { z } from "zod";

import { guildId, recheckCapability, sessionCapability } from "../../shared/access.ts";
import { discordId } from "../../shared/discord-ids.ts";
import { wireNull } from "../../shared/wire.ts";
import { publicCalendar } from "../lib/calendar.ts";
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
  if (sessionCapability(session.auth, "organization.read"))
    return connection(ctx, "discord", {
      ...server,
      description:
        "Manage Purdue Hackers Discord. Use guild_id 772576325897945119 for guild operations.",
    });
  if (!sessionCapability(session.auth, "public.read")) return wireNull;
  return defineMcpClientConnection({
    ...server,
    instanceKey: "discord-calendar",
    protocolVersionDiscovery: false,
    description: "Find the next guild-wide Hack Night on Purdue Hackers Discord.",
    tools: { allow: ["list_events"] },
    approval: async (call) =>
      call.toolName === "discord__list_events" &&
      !call.session.schedule &&
      !call.session.parent &&
      !call.abortSignal.aborted &&
      sessionCapability(call.session.auth, "public.read") &&
      z.strictObject({}).safeParse(call.toolInput).success &&
      (await recheckCapability(call.session.auth.current, "public.read"))
        ? "approved"
        : "denied",
    toolCall: {
      providedArguments: { guild_id: guildId, with_user_count: false },
      toModelOutput: (output) => ({ type: "json", value: publicCalendar(output, ctx.now) }),
    },
  });
});
