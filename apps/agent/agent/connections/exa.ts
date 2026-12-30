/** @fileoverview Public web research through the native Eve connection. */
import { discordSnapshot } from "@wack/discord/members.ts";
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import type { DynamicContext } from "eve/tools";
import { z } from "zod";

import {
  recheckCapability,
  sessionCapability,
  discordRead,
  type DiscordReader,
} from "../../lib/access.ts";
import { discordId } from "../../lib/policy.ts";
import { publicQuery, publicUrl } from "../../lib/search.ts";
import { wireNull } from "../../lib/wire.ts";

function canSearch(session: DynamicContext["session"]) {
  return !session.parent && !session.schedule && sessionCapability(session.auth, "public.read");
}

/** Share only this turn's Discord snapshot across the audience and member checks. */
export async function discoverSearch(ctx: DynamicContext, read: DiscordReader = discordRead) {
  const { session, turn } = ctx;
  const actor = session.auth.current;
  const parent = discordId.safeParse(actor?.attributes.channelId).data;
  if (turn?.status !== "running" || !actor || !parent || !canSearch(session)) return false;
  const eligible = await ctx.memo(
    [turn.id, actor.principalId, parent, actor.attributes.threadId],
    async ({ abortSignal }) => {
      if (abortSignal.aborted) return false;
      const snapshot = discordSnapshot(read);
      return (await recheckCapability(actor, "public.read", snapshot)) && !abortSignal.aborted;
    },
  );
  return eligible && canSearch(session) && session.auth.current?.principalId === actor.principalId;
}

const query = z.string().refine((value) => !!publicQuery(value));
const search = z.strictObject({ query, objective: query, numResults: z.number().optional() });
const fetchPages = z.strictObject({
  urls: z
    .array(
      publicUrl.refine(
        (url) => !/[?&](?:[\w-]*(?:key|token|password|signature|secret)|sig|auth)=/iu.test(url),
      ),
    )
    .min(1),
  query: query.optional(),
  offset: z.number().optional(),
  maxCharacters: z.number().optional(),
});

/** Inspect both the search terms and Exa's separate statement of the research objective. */
export function publicLookup(name: string, input: unknown) {
  return (
    (name === "exa__web_search_exa" && search.safeParse(input).success) ||
    (name === "exa__web_fetch_exa" && fetchPages.safeParse(input).success)
  );
}

export default defineDynamic(async (ctx) => {
  const token = process.env.EXA_API_KEY?.trim();
  if (!token || !(await discoverSearch(ctx))) return wireNull;
  return defineMcpClientConnection({
    url: "https://mcp.exa.ai/mcp",
    headers: { "x-api-key": token },
    protocolVersionDiscovery: false,
    description:
      "Search and fetch public pages. Keep private details and credentials out of queries. Cite original sources.",
    instanceKey: "exa-public",
    tools: { allow: ["web_search_exa", "web_fetch_exa"] },
    approval: async (call) =>
      !call.abortSignal.aborted &&
      canSearch(call.session) &&
      publicLookup(call.toolName, call.toolInput) &&
      (await recheckCapability(call.session.auth.current, "public.read"))
        ? "approved"
        : "denied",
  });
});
