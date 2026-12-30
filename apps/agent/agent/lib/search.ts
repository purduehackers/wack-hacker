/** @fileoverview Organizer searches can use public terms from the question, never the surrounding transcript. */

import { Result } from "better-result";
import { defineTool, type DynamicContext } from "eve/tools";
import { z } from "zod";

import { recheckCapability, sessionCapability, type DiscordReader } from "../../lib/access.ts";
import { discordId } from "../../lib/policy.ts";
import { publicQuery, searchEvidence, searchGateway } from "../../lib/search.ts";
export { exa, searchGateway } from "../../lib/search.ts";
const topic = z.strictObject({ query: z.string().trim().min(1).max(240) });
const unavailable = { error: "I couldn't verify any public search results." };
type Session = DynamicContext["session"];

/** Only the authenticated single-message request supplies search terms. */
export function searchRequest(session: Session, metadata: unknown) {
  const { current } = session.auth;
  const authorized =
    !session.parent &&
    !session.schedule &&
    (current?.attributes.organizer === "true" || current?.attributes.staff === "true") &&
    sessionCapability(session.auth, "public.read");
  const source = z
    .object({ source: discordId, request: z.string().trim().max(350) })
    .safeParse(authorized && metadata).data;
  return z.string().safeParse(authorized && (source?.request ?? "public research")).data;
}

/** Keep private history, tool results and credentials out of web queries. */
export function searchTopic(_request: string, input: unknown) {
  return publicQuery(topic.safeParse(input).data?.query);
}

/** Recheck both before egress and before returning any evidence to Eve. */
export async function organizerSearch(
  session: Session,
  { metadata, input }: { metadata: unknown; input: unknown },
  signal: AbortSignal,
  read?: DiscordReader,
  run: (query: string, signal: AbortSignal) => Promise<unknown> = searchGateway,
) {
  const request = searchRequest(session, metadata);
  const query = request && searchTopic(request, input);
  const allowed = async () =>
    !signal.aborted &&
    (await recheckCapability(session.auth.current, "public.read", read)) &&
    searchRequest(session, metadata) === request &&
    !signal.aborted;
  if (!query || !(await allowed())) return unavailable;
  const response = await Result.tryPromise(() => run(query, signal));
  if (Result.isError(response) || !(await allowed())) return unavailable;
  const evidence = searchEvidence(response.value);
  return evidence?.length ? { evidence } : unavailable;
}

export const organizerWebSearch = defineTool({
  annotations: { readOnlyHint: true },
  description:
    "Search public information with a focused query. Keep private details out. Cite source URLs.",
  inputSchema: topic,
  execute(input, { session, abortSignal }) {
    return organizerSearch(session, { metadata: session.turn.metadata, input }, abortSignal);
  },
});
