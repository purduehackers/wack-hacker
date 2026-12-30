/** @fileoverview Keep raw archive results out of Discord and model inputs. */

import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { archiveToken } from "../../lib/connections.ts";
import { wireNull } from "../../lib/wire.ts";
import {
  historyOutput,
  archiveTools,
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
      "Search across Purdue Hackers Discord. Start with alexandria_research for historical questions, decisions and dates. Ask a single short question (400 characters maximum). It follows leads across the archive and returns verified quotes including image text. Use alexandria for specific follow-ups. Use context for nearby discussion, related for semantic matches, or investigate with lead.open for a specific message. When narrowing by channel include lead.text.",
    instanceKey: "alexandria:" + session.id,
    protocolVersionDiscovery: false,
    auth: { getToken: async () => ({ token }) },
    tools: { allow: ["alexandria_research", "alexandria"] },
    approval: async (call) =>
      archiveTools.has(call.toolName) &&
      !call.session.parent &&
      !call.session.schedule &&
      (await authorized(
        call.toolInput,
        call.session.auth,
        call.abortSignal,
        undefined,
        call.toolName,
      ))
        ? "approved"
        : "denied",
    toolCall: {
      toModelOutput: (output, { callId, toolName }) =>
        historyOutput(
          session,
          callId,
          output,
          toolName.includes("__") ? toolName : "alexandria__" + toolName,
        ),
    },
  });
});
