/** @fileoverview Apply the same audience and query restrictions as the gateway search fallback. */

import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { recheckCapability, sessionCapability } from "../../lib/access.ts";
import { wireNull } from "../../lib/wire.ts";
import { searchRequest, searchTopic } from "../lib/search.ts";
import { discoverSearch } from "../tools/web_search.ts";

export default defineDynamic(async (ctx) => {
  const token = process.env.EXA_API_KEY?.trim();
  if (!token || !(await discoverSearch(ctx))) return wireNull;
  const request = searchRequest(ctx.session, ctx.turn?.metadata);
  return defineMcpClientConnection({
    url: "https://mcp.exa.ai/mcp",
    headers: { "x-api-key": token },
    protocolVersionDiscovery: false,
    description: request
      ? "Search public web pages using terms from the question and Purdue Hackers. Supply query only."
      : "Search public web pages and cite the original sources.",
    instanceKey: request ? "exa-topic" : "exa-public",
    tools: { allow: request ? ["web_search_exa"] : ["web_search_exa", "web_fetch_exa"] },
    approval: async (call) =>
      !call.abortSignal.aborted &&
      !call.session.parent &&
      !call.session.schedule &&
      sessionCapability(call.session.auth, "public.read") &&
      (request
        ? call.toolName === "exa__web_search_exa" && !!searchTopic(request, call.toolInput)
        : call.session.auth.current?.attributes.organizer === "false") &&
      (await recheckCapability(call.session.auth.current, "public.read"))
        ? "approved"
        : "denied",
  });
});
