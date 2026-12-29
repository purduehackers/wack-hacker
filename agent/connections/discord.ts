/** @fileoverview The Discord MCP and public events reader have different audiences. */
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { z } from "zod";

import { guildId, recheckCapability, sessionCapability } from "../../shared/access.ts";
import { discordId } from "../../shared/policy.ts";
import { wireNull } from "../../shared/wire.ts";
import { calendarCredentials, calendarEvent, hackNights } from "../lib/calendar.ts";

export { hackNights };

const listing = z
  .strictObject({
    id: discordId,
    guild_id: z.literal(guildId),
    name: z.string().regex(/^Hack Night(?: \d{1,4}(?:\.\d{1,4}){0,2})?$/u),
    scheduled_start_time: calendarEvent.shape.scheduled_start_time,
    source: z.string(),
  })
  .refine((entry) => entry.source === "https://discord.com/events/" + guildId + "/" + entry.id, {
    path: ["source"],
  });
export const discordEventReceipt = z.strictObject({ events: z.array(listing).max(1) });

/** The public reader is a fallback only when this session lacks an approved MCP reader. */
export function discordConfigured() {
  return !!calendarCredentials();
}

export default defineDynamic(({ session }) => {
  const provider = calendarCredentials();
  if (
    session.schedule ||
    session.parent ||
    !provider ||
    !sessionCapability(session.auth, "organization.read")
  )
    return wireNull;
  const { DISCORD_MCP_URL: url, DISCORD_MCP_TOKEN: token } = provider;
  return defineMcpClientConnection({
    url,
    description: "Read Purdue Hackers scheduled events on Discord to check Hack Night times.",
    instanceKey: `ph-discord-events:${url}`,
    auth: { getToken: async () => ({ token }) },
    protocolVersionDiscovery: false,
    tools: { allow: ["list_events"] },
    approval: async (call) =>
      call.toolName === "discord__list_events" &&
      !call.session.schedule &&
      !call.session.parent &&
      calendarCredentials()?.DISCORD_MCP_TOKEN === token &&
      !call.abortSignal.aborted &&
      sessionCapability(call.session.auth, "organization.read") &&
      z.strictObject({}).safeParse(call.toolInput).success &&
      (await recheckCapability(call.session.auth.current, "organization.read")) &&
      !call.abortSignal.aborted
        ? "approved"
        : "denied",
    toolCall: {
      toModelOutput: hackNights,
      providedArguments: { guild_id: guildId, with_user_count: false },
    },
  });
});
