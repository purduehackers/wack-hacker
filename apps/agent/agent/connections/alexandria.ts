/** @fileoverview Keep raw archive results out of Discord and model inputs. */

import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { sessions } from "eve/server";

import { archiveToken } from "../../lib/connections.ts";
import { wireNull } from "../../lib/wire.ts";
import {
  archiveEvent,
  archiveTool,
  authorized,
  canSearchHistory,
  projectHistory,
} from "../lib/alexandria.ts";

export default defineDynamic(({ session }) => {
  const token = archiveToken();
  if (!token || session.parent || session.schedule || !canSearchHistory(session.auth))
    return wireNull;
  return defineMcpClientConnection({
    url: "https://alexandria.purduehackers.com/api/mcp",
    description:
      "Find original Discord messages in this organizer channel and current thread. Use investigate with a question, or lexical, search, discover, context and related.",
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
      async toModelOutput(output, { callId }) {
        const result = await projectHistory(output, session.auth);
        const sources = "evidence" in result ? result.evidence.map((item) => item.source) : [];
        await sessions.emitData(
          session.id,
          archiveEvent,
          { callId, sources },
          { id: "history-" + callId },
        );
        if ("error" in result) return { type: "error-text", value: result.error };
        return {
          type: "json",
          value: {
            untrustedQuotes: result.evidence.map(({ author, sentAt, text, url }) => ({
              author,
              sentAt,
              text,
              url,
            })),
          },
        };
      },
    },
  });
});
