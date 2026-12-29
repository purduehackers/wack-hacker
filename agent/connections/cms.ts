/** @fileoverview Only published Hack Night details may leave the CMS connection. */
import { Result } from "better-result";
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { z } from "zod";

import { isConnectionUrl, sessionCapability } from "../../shared/access.ts";
import { wireNull } from "../../shared/wire.ts";

const credentials = z.object({
  CMS_MCP_URL: z.string().refine(isConnectionUrl),
  CMS_MCP_TOKEN: z.string().trim().min(1),
});

export const published = z.object({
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

/** The events website and the CMS must never compete for the same lookup. */
export function cmsConfigured() {
  return credentials.safeParse(process.env).success;
}

export default defineDynamic(({ session, now }) => {
  const provider = credentials.safeParse(process.env).data;
  if (
    session.schedule ||
    session.parent ||
    !provider ||
    !sessionCapability(session.auth, "public.read")
  )
    return wireNull;
  const { CMS_MCP_URL: url, CMS_MCP_TOKEN: token } = provider;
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
