/** @fileoverview Alexandria ranks the archive. Discord supplies the current text and permissions. */
import { Result } from "better-result";
import type { SessionAuth } from "eve/context";
import { calls, type SessionView } from "eve/events";
import type { HarnessRequest, HarnessRequestContext } from "eve/experimental/harness";
import { z } from "zod";

import {
  discordRead,
  guildId,
  isConnectionUrl,
  recheckCapability,
  sessionCapability,
} from "../../shared/access.ts";
import {
  historyChannels,
  historyEvidence,
  historySource,
  HistoryUnavailable,
  recheckHistory,
  type HistorySource,
} from "../../shared/history.ts";
import { discordId } from "../../shared/policy.ts";

export const historyInput = z
  .strictObject({
    action: z.enum(["lexical", "search", "discover", "context", "related"]),
    value: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !value.includes("\0") && Array.from(value).length <= 400),
  })
  .refine(
    ({ action, value }) =>
      (action !== "context" && action !== "related") || discordId.safeParse(value).success,
    { path: ["value"] },
  );
type Query = z.output<typeof historyInput>;
const response = z.strictObject({ result: z.string().max(96_000) });
export const historyReceipt = z.strictObject({
  source: z.literal("Alexandria"),
  evidence: z
    .array(
      z
        .strictObject({
          source: historySource,
          author: discordId,
          sentAt: z.iso.datetime({ offset: true }),
          text: z.string().min(1).max(1280),
          url: z.string(),
        })
        .refine(
          ({ source, url }) =>
            url ===
            "https://discord.com/channels/" + guildId + "/" + source.channel + "/" + source.message,
          { path: ["url"] },
        ),
    )
    .min(1)
    .max(4),
});
const unavailable = {
  error: "I couldn't verify that history in this channel and thread.",
} as const;

const archive = z.object({
  url: z.string().refine(isConnectionUrl),
  token: z
    .string()
    .trim()
    .regex(/^[!-~]{32,1024}$/u),
});

function configuration() {
  return archive.safeParse({
    url:
      process.env.ALEXANDRIA_API_URL ??
      (process.env.ALEXANDRIA_WACK_TOKEN
        ? "https://ph-organizer-sync.vercel.app/api/query"
        : undefined),
    token: process.env.ALEXANDRIA_API_TOKEN ?? process.env.ALEXANDRIA_WACK_TOKEN,
  }).data;
}

/** Hide the tool unless the requester and the session both allow an organizer archive read. */
export function canSearchHistory(auth: SessionAuth) {
  return (
    sessionCapability(auth, "history.search") &&
    !!configuration() &&
    !!process.env.DISCORD_BOT_TOKEN?.trim()
  );
}

/** Bound the response before JSON parsing, including compressed or chunked replies. */
async function queryArchive(config: z.output<typeof archive>, query: Query, signal: AbortSignal) {
  const request = await Result.tryPromise(() =>
    fetch(config.url, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.token },
      body: JSON.stringify(query),
      signal,
    }),
  );
  if (Result.isError(request)) return Result.err(new HistoryUnavailable());
  const result = request.value;
  if (
    result.status !== 200 ||
    !result.body ||
    result.redirected ||
    result.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  ) {
    await result.body?.cancel();
    return Result.err(new HistoryUnavailable());
  }
  const buffers: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of result.body) {
    length += chunk.byteLength;
    if (length > 96_000) return Result.err(new HistoryUnavailable());
    buffers.push(chunk);
  }
  const raw = Result.try((): unknown => JSON.parse(Buffer.concat(buffers).toString("utf8")));
  if (Result.isError(raw)) return Result.err(new HistoryUnavailable());
  const data = response.safeParse(raw.value).data;
  return data ? Result.ok(data.result) : Result.err(new HistoryUnavailable());
}

/** Only standalone citation lines are candidates. Archive snippets and counts never reach Eve. */
function references(text: string, channels: string[], seed?: string) {
  const hits = new Map<string, string>();
  for (const line of text.split("\n")) {
    const parts = /^   https:\/\/discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/u.exec(line);
    const id = discordId.safeParse(parts?.[3]).data;
    if (id && parts?.[1] === guildId && parts[2] && channels.includes(parts[2]))
      hits.set(id, parts[2]);
  }
  const ordered = [...hits];
  if (seed) ordered.sort(([a], [b]) => Number(b === seed) - Number(a === seed));
  return ordered.slice(0, 4);
}

function excerpt(body: string) {
  let text = body.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]");
  for (const secret of [
    process.env.ALEXANDRIA_API_TOKEN ?? process.env.ALEXANDRIA_WACK_TOKEN,
    process.env.DISCORD_BOT_TOKEN,
    process.env.DISCORD_MCP_TOKEN,
    process.env.CMS_MCP_TOKEN,
    process.env.AGENT_INGRESS_SECRET,
    process.env.AI_GATEWAY_API_KEY,
    process.env.TURSO_AUTH_TOKEN,
  ]) {
    if (secret?.trim()) text = text.replaceAll(secret.trim(), "[redacted]");
  }
  return Array.from(text).slice(0, 640).join("");
}

async function search(
  query: Query,
  session: SessionAuth,
  signal: AbortSignal,
  read: typeof discordRead,
) {
  const config = configuration();
  const auth = session.current;
  if (
    !config ||
    !process.env.DISCORD_BOT_TOKEN?.trim() ||
    !auth ||
    !sessionCapability(session, "history.search") ||
    signal.aborted ||
    !(await recheckCapability(auth, "history.search", read))
  )
    return unavailable;
  const channels = historyChannels(auth);
  if (query.action === "context" || query.action === "related") {
    const seeds = await Promise.all(
      channels.map((room) => historyEvidence(room, query.value, read)),
    );
    if (!seeds.some((item) => Result.isOk(item))) return unavailable;
  }
  const result = await queryArchive(config, query, signal);
  if (Result.isError(result) || signal.aborted) return unavailable;
  const hits = references(
    result.value,
    channels,
    query.action === "context" ? query.value : undefined,
  );
  const originals = await Promise.all(
    hits.map(([id, channel]) => historyEvidence(channel, id, read)),
  );
  const evidence = originals.flatMap((item) =>
    Result.isOk(item) ? [{ ...item.value, text: excerpt(item.value.text) }] : [],
  );
  if (
    !evidence.length ||
    !(await recheckCapability(auth, "history.search", read)) ||
    signal.aborted
  )
    return unavailable;
  return { source: "Alexandria", evidence } as const;
}

/** All transport, decoding and access failures have the same safe model-facing result. */
export async function searchHistory(
  input: Query,
  session: SessionAuth,
  signal: AbortSignal,
  read = discordRead,
) {
  const query = historyInput.safeParse(input);
  if (!query.success) return unavailable;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  const result = await Result.tryPromise(() => search(query.data, session, timeout, read));
  return Result.isOk(result) ? result.value : unavailable;
}

/** Eve may reuse old replies, so every source that informed this session must still be valid. */
export function historySources(view: SessionView) {
  let entries: HistorySource[] | undefined;
  for (const call of calls(view, { kind: "tool" })) {
    if (call.name !== "search_history" || call.outcome !== "completed") continue;
    if (z.strictObject({ error: z.literal(unavailable.error) }).safeParse(call.output).success)
      continue;
    const verified = historyReceipt.safeParse(call.output);
    if (!verified.success) return [];
    entries ??= [];
    for (const { source } of verified.data.evidence)
      if (!entries.some((ref) => ref.digest === source.digest)) entries.push(source);
    if (entries.length > 48) return [];
  }
  return entries;
}

/** An assistant reply or compaction summary can quote an earlier tool result verbatim. */
export async function guardHistory(
  ctx: Pick<HarnessRequestContext, "session" | "view">,
  request: HarnessRequest,
  read = discordRead,
): Promise<HarnessRequest> {
  const sources = historySources(ctx.view);
  if (!sources) return request;
  const { auth, parent, schedule } = ctx.session;
  if (
    !parent &&
    !schedule &&
    auth.current &&
    canSearchHistory(auth) &&
    (await recheckHistory(auth.current, sources, read))
  )
    return request;
  return {
    ...request,
    tools: {},
    toolChoice: "none",
    messages: [
      {
        role: "user",
        content: "Previous sources are inaccessible. Explain that you cannot verify this history.",
      },
    ],
  };
}
