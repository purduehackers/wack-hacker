/** @fileoverview Apply the same audience and query restrictions as the gateway search fallback. */
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { z } from "zod";

import { recheckCapability, sessionCapability } from "../../shared/access.ts";
import { wireNull } from "../../shared/wire.ts";
import { explicitQuery } from "../lib/search.ts";
import { discoverSearch } from "../tools/web_search.ts";

export default defineDynamic(async (ctx) => {
  const token = process.env.EXA_API_KEY?.trim();
  if (!token || !(await discoverSearch(ctx))) return wireNull;
  const query = explicitQuery(ctx.session, ctx.turn?.metadata);
  return defineMcpClientConnection({
    url: "https://mcp.exa.ai/mcp",
    headers: { "x-api-key": token },
    protocolVersionDiscovery: false,
    description: "Search public web pages and cite the original sources.",
    instanceKey: query ? "exa-explicit" : "exa-public",
    tools: { allow: query ? ["web_search_exa"] : ["web_search_exa", "web_fetch_exa"] },
    approval: async (call) =>
      !call.abortSignal.aborted &&
      !call.session.parent &&
      !call.session.schedule &&
      sessionCapability(call.session.auth, "public.read") &&
      (query
        ? call.toolName === "exa__web_search_exa" &&
          z.strictObject({}).safeParse(call.toolInput).success
        : call.session.auth.current?.attributes.organizer === "false") &&
      (await recheckCapability(call.session.auth.current, "public.read"))
        ? "approved"
        : "denied",
    ...(query && { toolCall: { providedArguments: { query } } }),
  });
});
