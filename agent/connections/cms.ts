import { Result } from "better-result";
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { z } from "zod";

import { isConnectionUrl, sessionCapability } from "../../shared/access.ts";
import { wireNull } from "../../shared/wire.ts";

const published = z.object({
  eventType: z.literal("hack-night"),
  name: z.string().min(1).max(250),
  slug: z.string().regex(/^[a-z0-9.-]{1,150}$/u),
  start: z.iso.datetime({ offset: true }),
  published: z.literal(true),
});

/** Payload also reports errors as text. Only show the selected fields of a published event. */
export function publicEvent(output: unknown) {
  const text = z.string().max(4000).safeParse(output).data ?? "";
  const json =
    /^Collection: "events"\nTotal: \d+ documents\nPage: 1 of \d+\n\n```json\n([^\n]+)\n```$/u.exec(
      text,
    )?.[1];
  const decoded = Result.try((): unknown => (json ? JSON.parse(json) : output));
  const event = Result.isOk(decoded) ? published.safeParse(decoded.value).data : undefined;
  if (event) return { type: "json" as const, value: event };
  return { type: "error-text" as const, value: "Couldn't verify the next published Hack Night." };
}

export default defineDynamic(({ session, now }) => {
  const url = process.env.CMS_MCP_URL;
  const token = process.env.CMS_MCP_TOKEN?.trim();
  if (
    session.schedule ||
    session.parent ||
    !isConnectionUrl(url) ||
    !token ||
    !sessionCapability(session.auth, "public.read")
  )
    return wireNull;
  return defineMcpClientConnection({
    url,
    description: "Read the next published Hack Night on the Purdue Hackers events website.",
    instanceKey: `ph-cms-events:${url}`,
    auth: { getToken: async () => ({ token }) },
    protocolVersionDiscovery: false,
    tools: { allow: ["findEvents"] },
    approval: (call) =>
      call.toolName === "cms__findEvents" &&
      !call.session.schedule &&
      !call.session.parent &&
      process.env.CMS_MCP_URL === url &&
      process.env.CMS_MCP_TOKEN?.trim() === token &&
      !call.abortSignal.aborted &&
      sessionCapability(call.session.auth, "public.read") &&
      z.strictObject({}).safeParse(call.toolInput).success
        ? "approved"
        : "denied",
    toolCall: {
      toModelOutput: publicEvent,
      providedArguments: {
        // Payload skips the publication filter when it receives a document ID.
        id: "",
        draft: false,
        depth: 0,
        limit: 1,
        page: 1,
        sort: "start",
        select: JSON.stringify({
          eventType: true,
          name: true,
          slug: true,
          start: true,
          published: true,
        }),
        where: JSON.stringify({
          published: { equals: true },
          eventType: { equals: "hack-night" },
          start: { greater_than: now.toISOString() },
        }),
      },
    },
  });
});
