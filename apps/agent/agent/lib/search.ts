/** @fileoverview Public search terms are independent of grouping and requester role. */

import { Result } from "better-result";
import { defineTool, type DynamicContext } from "eve/tools";
import { z } from "zod";

import { recheckCapability, sessionCapability, type DiscordReader } from "../../lib/access.ts";
import { publicQuery, searchEvidence, searchGateway } from "../../lib/search.ts";
export { searchGateway } from "../../lib/search.ts";
const topic = z.strictObject({ query: z.string().trim().min(1).max(240) });
const unavailable = { error: "I couldn't verify any public search results." };
type Session = DynamicContext["session"];

/** Only direct interactive sessions can send queries to a public search service. */
export function canSearch(session: Session) {
  return !session.parent && !session.schedule && sessionCapability(session.auth, "public.read");
}

/** Check the outgoing query, even when Discord grouped several input messages. */
export function searchTopic(input: unknown) {
  return publicQuery(topic.safeParse(input).data?.query);
}

/** Recheck both before egress and before returning any evidence to Eve. */
export async function publicSearch(
  session: Session,
  input: unknown,
  signal: AbortSignal,
  read?: DiscordReader,
  run: (query: string, signal: AbortSignal) => Promise<unknown> = searchGateway,
) {
  const owner = session.auth.current?.principalId;
  const query = canSearch(session) && searchTopic(input);
  const allowed = async () =>
    !signal.aborted &&
    (await recheckCapability(session.auth.current, "public.read", read)) &&
    canSearch(session) &&
    owner === session.auth.current?.principalId &&
    !signal.aborted;
  if (!query || !(await allowed())) return unavailable;
  const response = await Result.tryPromise(() => run(query, signal));
  if (Result.isError(response) || !(await allowed())) return unavailable;
  const evidence = searchEvidence(response.value);
  return evidence?.length ? { evidence } : unavailable;
}

export const publicWebSearch = defineTool({
  annotations: { readOnlyHint: true },
  description:
    "Search public information with a focused query. Keep private details out. Cite source URLs.",
  inputSchema: topic,
  execute(input, { session, abortSignal }) {
    return publicSearch(session, input, abortSignal);
  },
});
