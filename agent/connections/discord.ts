import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { canUseConnections, isConnectionUrl, guildId } from "../../shared/access.ts";
import { wireNull } from "../../shared/wire.ts";

export default defineDynamic(({ session }) => {
  const url = process.env.DISCORD_MCP_URL;
  const token = process.env.DISCORD_MCP_TOKEN?.trim();
  if (!isConnectionUrl(url) || !token || !canUseConnections(session.auth)) return wireNull;
  return defineMcpClientConnection({
    url,
    description: "Read Purdue Hackers scheduled events on Discord to check Hack Night times.",
    instanceKey: `ph-discord-events:${url}`,
    headers: () => ({ "X-Discord-Token": token }),
    protocolVersionDiscovery: false,
    tools: { allow: ["list_events"] },
    toolCall: { providedArguments: { guild_id: guildId, with_user_count: false } },
  });
});
