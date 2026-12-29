/** @fileoverview Alexandria ranks the archive. Discord supplies the current text and permissions. */

import type { SessionAuth } from "eve/context";
import { calls, data, type SessionView } from "eve/events";
import type { HarnessRequest, HarnessRequestContext } from "eve/experimental/harness";
import { z } from "zod";

import { discordRead, guildId, recheckCapability, sessionCapability } from "../../shared/access.ts";
import {
  historyChannels,
  historyEvidence,
  historySource,
  recheckHistory,
  type HistorySource,
} from "../../shared/history.ts";
import { discordId } from "../../shared/policy.ts";

export const archiveTool = "alexandria__alexandria";
export const archiveEvent = "discord.history.sources";
const record = z.strictObject({ callId: z.string(), sources: z.array(historySource).max(4) });

const question = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes("\0") && Array.from(value).length <= 400);
const lead = z.object({
  channel: discordId.optional(),
  open: discordId.optional(),
  around: discordId.optional(),
  anchors: z.array(discordId).max(8).optional(),
  channelOf: discordId.optional(),
  authorOf: discordId.optional(),
});
export const historyInput = z
  .strictObject({
    action: z
      .enum(["investigate", "lexical", "search", "discover", "context", "related"])
      .default("investigate"),
    question,
    lead: lead.optional(),
  })
  .refine(
    (input) =>
      (!input.lead || input.action === "investigate") &&
      ((input.action !== "context" && input.action !== "related") ||
        discordId.safeParse(input.question).success),
  );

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

/** The MCP server requires its dedicated archive bearer. */
export function archiveToken() {
  return z
    .string()
    .trim()
    .regex(/^[!-~]{32,1024}$/u)
    .safeParse(process.env.ALEXANDRIA_MCP_TOKEN).data;
}

/** Missing Discord credentials also prevent citation verification. */
export function canSearchHistory(auth: SessionAuth) {
  return (
    sessionCapability(auth, "history.search") &&
    !!archiveToken() &&
    !!process.env.DISCORD_BOT_TOKEN?.trim()
  );
}

/** Reject message seeds outside the current Discord audience before asking the archive. */
export async function authorized(
  input: unknown,
  session: SessionAuth,
  signal: AbortSignal,
  read = discordRead,
) {
  const query = historyInput.safeParse(input).data;
  const auth = session.current;
  if (!auth || !query || signal.aborted || !canSearchHistory(session)) return false;
  const channels = historyChannels(auth);
  const filter = query.lead;
  if (filter?.channel && !channels.includes(filter.channel)) return false;
  if (!(await recheckCapability(auth, "history.search", read))) return false;
  const seeds = new Set([
    filter?.open,
    filter?.around,
    filter?.authorOf,
    filter?.channelOf,
    ...(filter?.anchors ?? []),
  ]);
  if (query.action === "context" || query.action === "related") seeds.add(query.question);
  for (const anchor of seeds) {
    if (!anchor) continue;
    const checks = await Promise.all(channels.map((room) => historyEvidence(room, anchor, read)));
    if (!checks.some((item) => item.isOk()) || signal.aborted) return false;
  }
  return !signal.aborted;
}

/** Investigate lists message IDs until opened. Never trust a snippet or an inferred channel. */
function references(text: string, channels: string[]) {
  const hits = new Map<string, string[]>();
  let anchor = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("[▶ SEED]")) anchor = true;
    const url = /^ {0,3}https:\/\/discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/u.exec(line);
    const id = discordId.safeParse(url?.[3]).data;
    if (id && url?.[1] === guildId && url[2] && channels.includes(url[2])) {
      hits.set(id, [url[2]]);
      if (anchor)
        return [[id, [url[2]]] as const, ...[...hits].filter(([key]) => key !== id)].slice(0, 4);
    }
    const header = /^\[(\d{15,22})\] \d{4}-\d\d-\d\dT\d\d:\d\d/u.exec(line);
    if (header?.[1] && !hits.has(header[1])) hits.set(header[1], channels);
  }
  return [...hits].slice(0, 4);
}

function excerpt(body: string) {
  let text = body.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]");
  for (const secret of [
    process.env.ALEXANDRIA_MCP_TOKEN,
    process.env.DISCORD_BOT_TOKEN,
    process.env.CMS_MCP_TOKEN,
    process.env.AGENT_INGRESS_SECRET,
    process.env.AI_GATEWAY_API_KEY,
    process.env.TURSO_AUTH_TOKEN,
  ]) {
    if (secret?.trim()) text = text.replaceAll(secret.trim(), "[redacted]");
  }
  return Array.from(text).slice(0, 640).join("");
}

/** Eve passes the normalized text of the one permitted MCP tool. */
export async function projectHistory(output: unknown, session: SessionAuth, read = discordRead) {
  const text = z.string().max(96_000).safeParse(output).data;
  const auth = session.current;
  if (!text || !auth || !canSearchHistory(session)) return unavailable;
  const originals = await Promise.all(
    references(text, historyChannels(auth)).map(async ([id, channels]) => {
      for (const room of channels) {
        const original = await historyEvidence(room, id, read);
        if (original.isOk()) return [{ ...original.value, text: excerpt(original.value.text) }];
      }
      return [];
    }),
  );
  const evidence = originals.flat();
  if (!evidence.length || !(await recheckCapability(auth, "history.search", read)))
    return unavailable;
  return { source: "Alexandria", evidence } as const;
}

/** Only accept citations emitted for this exact MCP invocation. */
export function projectedSources(view: SessionView, callId: string) {
  return data(view, { kind: archiveEvent })
    .map((entry) => record.safeParse(entry.value).data)
    .find((receipt) => receipt?.callId === callId)?.sources;
}

/** Existing Eve sessions may contain pre-MCP receipts. Only use the checked projection for MCP calls. */
export function historySources(view: SessionView, latestData?: SessionView) {
  let entries: HistorySource[] | undefined;
  for (const call of calls(view, { kind: "tool" })) {
    if (call.outcome !== "completed") continue;
    let sources: HistorySource[] | undefined;
    if (call.name === archiveTool)
      sources =
        projectedSources(view, call.callId) ??
        (latestData && projectedSources(latestData, call.callId));
    else if (call.name === "search_history") {
      if (z.strictObject({ error: z.literal(unavailable.error) }).safeParse(call.output).success)
        continue;
      sources = historyReceipt.safeParse(call.output).data?.evidence.map((item) => item.source);
    } else continue;
    if (!sources) return [];
    for (const item of sources) {
      entries ??= [];
      if (!entries.some((ref) => ref.digest === item.digest)) entries.push(item);
      if (entries.length > 48) return [];
    }
  }
  return entries;
}

/** An assistant reply or compaction summary can quote an earlier tool result verbatim. */
export async function guardHistory(
  ctx: Pick<HarnessRequestContext, "session" | "view"> & { latestData?: SessionView },
  request: HarnessRequest,
  read = discordRead,
): Promise<HarnessRequest> {
  const sources = historySources(ctx.view, ctx.latestData);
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
  console.warn(
    "History withheld",
    sources.length ? "Discord revalidation failed" : "missing citation receipt",
  );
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
