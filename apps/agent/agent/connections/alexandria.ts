/** @fileoverview Keep raw archive results out of Discord and model inputs. */

import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { archiveToken } from "../../lib/connections.ts";
import { wireNull } from "../../lib/wire.ts";
import {
  historyOutput,
  archiveTool,
  authorized,
  canSearchHistory,
  archiveUrl,
} from "../lib/alexandria.ts";

export default defineDynamic(({ session }) => {
  const token = archiveToken();
  if (!token || session.parent || session.schedule || !canSearchHistory(session.auth))
    return wireNull;
  return defineMcpClientConnection({
    url: archiveUrl,
    description:
      "Search across Purdue Hackers Discord. Start with action search and a question for ranked citations. Use context for nearby discussion, related for semantic matches, or investigate with lead.open for a specific message. When narrowing by channel include lead.text.",
    instanceKey: "alexandria:" + session.id,
    protocolVersionDiscovery: false,
    auth: { getToken: async () => ({ token }) },
    tools: { allow: ["alexandria"] },
    approval: async (call) =>
      call.toolName === archiveTool &&
      !call.session.parent &&
      !call.session.schedule &&
      (await authorized(call.toolInput, call.session.auth, call.abortSignal))
        ? "approved"
        : "denied",
    toolCall: {
      toModelOutput: (output, { callId }) => historyOutput(session, callId, output, archiveTool),
    },
  });
});
