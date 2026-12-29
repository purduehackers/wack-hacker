import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { z } from "zod";

import {
  guildId,
  isConnectionUrl,
  recheckCapability,
  sessionCapability,
} from "../../shared/access.ts";
import { discordId } from "../../shared/policy.ts";
import { wireNull } from "../../shared/wire.ts";

const schedule = z.object({
  events: z
    .array(
      z.object({
        id: discordId,
        guild_id: z.literal(guildId),
        channel_id: discordId.nullable(),
        entity_type: z.literal([1, 2, 3]),
        status: z.literal([1, 2, 3, 4]),
        name: z.string().min(1).max(100),
        scheduled_start_time: z.iso.datetime({ offset: true }),
        scheduled_end_time: z.iso.datetime({ offset: true }).nullable(),
        entity_metadata: z.object({ location: z.string().max(100).optional() }).nullable(),
      }),
    )
    .max(500),
});

/** The MCP credential can see other channels. Only show guild-wide Hack Night listings. */
export function hackNights(output: unknown) {
  const listing = schedule.safeParse(output).data;
  if (!listing)
    return { type: "error-text" as const, value: "Couldn't verify the Discord event schedule." };
  const events = listing.events.filter(
    (entry) =>
      entry.entity_type === 3 &&
      !entry.channel_id &&
      entry.status <= 2 &&
      /\bhack\s*night\b/iu.test(entry.name),
  );
  return { type: "json" as const, value: { events } };
}

export default defineDynamic(({ session }) => {
  const url = process.env.DISCORD_MCP_URL;
  const token = process.env.DISCORD_MCP_TOKEN?.trim();
  if (
    session.schedule ||
    session.parent ||
    !isConnectionUrl(url) ||
    !token ||
    !sessionCapability(session.auth, "organization.read")
  )
    return wireNull;
  return defineMcpClientConnection({
    url,
    description: "Read Purdue Hackers scheduled events on Discord to check Hack Night times.",
    instanceKey: `ph-discord-events:${url}`,
    headers: () => ({ "X-Discord-Token": token }),
    protocolVersionDiscovery: false,
    tools: { allow: ["list_events"] },
    approval: async (call) =>
      call.toolName === "discord__list_events" &&
      !call.session.schedule &&
      !call.session.parent &&
      process.env.DISCORD_MCP_URL === url &&
      process.env.DISCORD_MCP_TOKEN?.trim() === token &&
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
