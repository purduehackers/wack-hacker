import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { canUseConnections, isConnectionUrl } from "../../shared/access.ts";
import { wireNull } from "../../shared/wire.ts";

export default defineDynamic(({ session, now }) => {
  const url = process.env.CMS_MCP_URL;
  const token = process.env.CMS_MCP_TOKEN?.trim();
  if (!isConnectionUrl(url) || !token || !canUseConnections(session.auth)) return wireNull;
  return defineMcpClientConnection({
    url,
    description: "Read the next published Hack Night on the Purdue Hackers events website.",
    instanceKey: `ph-cms-events:${url}`,
    auth: { getToken: async () => ({ token }) },
    protocolVersionDiscovery: false,
    tools: { allow: ["findEvents"] },
    toolCall: {
      providedArguments: {
        // Payload skips the publication filter when it receives a document ID.
        id: "",
        draft: false,
        depth: 0,
        limit: 1,
        page: 1,
        sort: "start",
        select: JSON.stringify({ id: true, name: true, slug: true, start: true, published: true }),
        where: JSON.stringify({
          published: { equals: true },
          eventType: { equals: "hack-night" },
          start: { greater_than: now.toISOString() },
        }),
      },
    },
  });
});
