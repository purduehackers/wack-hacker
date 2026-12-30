/** @fileoverview Keep raw archive results out of Discord and model inputs. */

import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { archiveToken } from "../../lib/connections.ts";
import { wireNull } from "../../lib/wire.ts";
import {
  historyOutput,
  archiveTool,
  authorized,
  canSearchHistory,
  historySources,
} from "../lib/alexandria.ts";

export default defineDynamic(({ session, view }) => {
  const token = archiveToken();
  if (!token || session.parent || session.schedule || !canSearchHistory(session.auth))
    return wireNull;
  return defineMcpClientConnection({
    url: "https://alexandria.purduehackers.com/api/mcp",
    description:
      "Search across Purdue Hackers Discord. Start with action search and a question for ranked citations. Open a returned ID with context or related. Only live, shareable originals are returned.",
    instanceKey: "alexandria:" + session.id,
    protocolVersionDiscovery: false,
    auth: { getToken: async () => ({ token }) },
    tools: { allow: ["alexandria"] },
    approval: async (call) =>
      call.toolName === archiveTool &&
      !call.session.parent &&
      !call.session.schedule &&
      (await authorized(
        call.toolInput,
        call.session.auth,
        call.abortSignal,
        undefined,
        historySources(view),
      ))
        ? "approved"
        : "denied",
    toolCall: {
      toModelOutput: (output, { callId }) => historyOutput(session, callId, output, archiveTool),
    },
  });
});
