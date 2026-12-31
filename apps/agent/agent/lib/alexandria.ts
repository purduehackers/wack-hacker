/** @fileoverview Alexandria ranks the archive. Discord supplies the current text and permissions. */

import { discordSnapshot } from "@wack/discord/members.ts";
import { Result } from "better-result";
import type { DynamicContext } from "eve/connections";
import type { SessionAuth, SessionAuthContext } from "eve/context";
import { calls, data, type SessionView } from "eve/events";
import type { HarnessRequest, HarnessRequestContext } from "eve/experimental/harness";
import { sessions } from "eve/server";
import { z } from "zod";

import { discordRead, guildId, recheckCapability, sessionCapability } from "../../lib/access.ts";
import { archiveToken } from "../../lib/connections.ts";
import {
  archiveRow,
  discordHistory,
  historyAccess,
  historyEvidence,
  historySource,
  recheckHistory,
  threadReader,
  type HistorySource,
} from "../../lib/history.ts";
import { withMcp } from "../../lib/mcp.ts";
import { discordId } from "../../lib/policy.ts";
import { redactProviderText } from "./providers/lib/policy/provider-redaction.ts";

export const archiveUrl = "https://alexandria.purduehackers.com/api/mcp";
export const archiveTool = "alexandria__alexandria";
export const researchTool = "alexandria__alexandria_research";
export const archiveTools = new Set([archiveTool, researchTool]);
const report = z.object({ evidence: z.array(archiveRow) });
export const historyReset = "discord.history.reset";
export const archiveEvent = "discord.history.sources";
const record = z.strictObject({ callId: z.string(), sources: z.array(historySource) });

const question = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes("\0"));
const lead = z.strictObject({
  text: question.optional(),
  all: z.array(question).min(1).max(8).optional(),
  any: z.array(question).min(1).max(8).optional(),
  author: discordId.optional(),
  mentions: discordId.optional(),
  channelName: z.string().max(80).optional(),
  authorName: z.string().max(80).optional(),
  since: z.iso.date().optional(),
  until: z.iso.date().optional(),
  kind: z.enum(["body", "embed"]).optional(),
  sort: z.enum(["match", "new", "old"]).optional(),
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
          text: z.string().min(1).max(6000),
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
const unavailable = { error: "Discord history could not be verified." } as const;

/** Missing Discord credentials also prevent citation verification. */
export function canSearchHistory(auth: SessionAuth) {
  return (
    sessionCapability(auth, "history.search") &&
    !!archiveToken() &&
    !!process.env.DISCORD_BOT_TOKEN?.trim()
  );
}

/** Message IDs can point anywhere in the archive. Verify originals before exposing evidence. */
export async function authorized(
  input: unknown,
  session: SessionAuth,
  signal: AbortSignal,
  read = discordRead,
  key = archiveTool,
) {
  if (!archiveTools.has(key)) return false;
  if (
    key === researchTool &&
    !z.strictObject({ question, deep: z.boolean().optional() }).safeParse(input).success
  )
    return false;
  const query = historyInput.safeParse(
    key === researchTool ? z.object({ question }).safeParse(input).data : input,
  ).data;
  const auth = session.current;
  if (!auth || !query || signal.aborted || !canSearchHistory(session)) return false;
  const snapshot = discordSnapshot(read);
  const channel = query.lead?.channel;
  return (
    (await recheckCapability(auth, "history.search", snapshot)) &&
    (!channel || (await historyAccess(auth, channel, snapshot))) &&
    !signal.aborted
  );
}

const citation = z.tuple([z.string(), z.literal(guildId), discordId, discordId]);
const permalink = /^ {0,3}https:\/\/discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/u;

function nearest(hits: Map<string, string>, priority: Map<string, number>, seed: number) {
  const rows = [...hits];
  if (seed >= 0) {
    for (const [i, [id]] of rows.entries())
      if (!priority.has(id)) priority.set(id, Math.abs(i - seed));
    rows.sort(([a], [b]) => (priority.get(a) ?? 0) - (priority.get(b) ?? 0));
  }
  return rows.slice(0, 12);
}

/** Investigate lists message IDs until opened. Never trust a snippet or an inferred channel. */
function references(text: string) {
  const hits = new Map<string, string>();
  // A context page puts earlier messages first. Preserve later replies and corrections.
  const priority = new Map<string, number>();
  let position = "";
  let seed = -1;
  for (const line of text.split("\n")) {
    const timeline = /^\[(▶ SEED|parent|reply|before|after)\] /u.exec(line);
    if (timeline?.[1]) position = timeline[1];
    const original = citation.safeParse(permalink.exec(line)).data;
    if (original) {
      const [, , room, id] = original;
      hits.set(id, room);
      if (position === "▶ SEED") seed = hits.size - 1;
      if (position === "▶ SEED" || position === "parent" || position === "reply")
        priority.set(id, position === "▶ SEED" ? -2 : -1);
      position = "";
    }
    const header = /^\[(\d{15,22})\] \d{4}-\d\d-\d\dT\d\d:\d\d/u.exec(line);
    if (header?.[1] && !hits.has(header[1])) hits.set(header[1], "");
  }
  return nearest(hits, priority, seed);
}

function redactQuote(body: string) {
  const text = redactProviderText(body);
  const key = process.env.AI_GATEWAY_API_KEY?.trim();
  return key ? text.replaceAll(key, "[REDACTED]") : text;
}

const coordinate = z.object({ channel_id: discordId, id: discordId });
const messages = z.union([
  z.object({ message: coordinate }).transform(({ message }) => [message]),
  z
    .object({ messages: z.array(z.union([coordinate, z.array(coordinate)])) })
    .transform(({ messages }) => messages.flat()),
]);

/** Open only unresolved IDs. A returned link must match the requested message and guild. */
async function originals(ids: string[]) {
  const token = archiveToken();
  if (!token || !ids.length) return new Map<string, string>();
  const signal = AbortSignal.timeout(8000);
  const result = await withMcp(
    "Alexandria",
    signal,
    async () => ({
      type: "http",
      url: archiveUrl,
      headers: { authorization: "Bearer " + token },
      redirect: "error",
    }),
    async (client) => {
      const rooms = new Map<string, string>();
      await Promise.all(
        ids.map(async (id) => {
          const reply = await client.callTool({
            name: "alexandria",
            arguments: { action: "investigate", question: "Open original", lead: { open: id } },
            options: { signal, timeout: 7500 },
          });
          if (reply.isError) return;
          const messagesBefore = z
            .array(z.object({ type: z.literal("text"), text: z.string().max(96_000) }))
            .safeParse(reply.content).data;
          for (const item of messagesBefore ?? []) {
            const room = references(item.text).find(([key]) => key === id)?.[1];
            if (room) rooms.set(id, room);
          }
        }),
      );
      return Result.ok(rooms);
    },
  );
  return result.unwrapOr(new Map<string, string>());
}

function researchRows(output: unknown) {
  const text = z.string().safeParse(output).data;
  const parsed = text ? Result.try((): unknown => JSON.parse(text)).unwrapOr(undefined) : output;
  return report.safeParse(parsed).data?.evidence.slice(0, 24) ?? [];
}

/**
 * Divide the text budget across a page so a long message cannot hide later evidence.
 * @see ../../../../AGENTS.md#discord-thread-recaps
 */
async function projectDiscord(
  auth: SessionAuthContext,
  output: unknown,
  key: string,
  read: typeof discordRead,
) {
  const page = messages.safeParse(output).data;
  if (!page || !(await recheckCapability(auth, "history.search", read))) return unavailable;
  const { channelId, threadId, discordMessageId } = auth.attributes;
  const thread =
    key === "discord__fetch_messages" &&
    threadId !== channelId &&
    page.every((item) => item.channel_id === threadId);
  const request = thread && discordId.safeParse(discordMessageId).data;
  const ids = new Map<string, string>();
  for (const item of page)
    if (!request || item.id.padStart(20, "0") < request.padStart(20, "0"))
      ids.set(item.id, item.channel_id);
  const requested = [...ids].map(([message, channel]) => ({ message, channel }));
  const snapshot = discordSnapshot(read);
  const reader = thread ? await threadReader(auth, requested, snapshot) : snapshot;
  const evidence = [];
  let partial = false;
  const budget = Math.floor((thread ? 32_000 : 24_000) / Math.max(1, requested.length));
  for (let i = 0; i < requested.length; i += 4) {
    const batch = await Promise.all(
      requested.slice(i, i + 4).map(async ({ channel, message }) => {
        if (!(await historyAccess(auth, channel, snapshot))) return [];
        const result = await historyEvidence(channel, message, reader);
        return result.isOk() ? [result.value] : [];
      }),
    );
    for (const item of batch.flat()) {
      const text = redactQuote(item.text);
      if (text.length > budget) partial = true;
      evidence.push({
        ...item,
        text: text.length > budget ? text.slice(0, budget - 1).toWellFormed() + "…" : text,
      });
    }
  }
  if (
    (requested.length && !evidence.length) ||
    !(await recheckCapability(auth, "history.search", read))
  )
    return unavailable;
  return {
    source: "Discord",
    evidence,
    ...((partial || evidence.length < requested.length) && { partial: true }),
  } as const;
}

/** Both MCPs supply candidates. Return only current originals the requester may read. */
export async function projectHistory(
  output: unknown,
  session: SessionAuth,
  read = discordRead,
  key = archiveTool,
  resolve = originals,
) {
  const auth = session.current;
  if (!auth || !sessionCapability(session, "history.search")) return unavailable;
  if (discordHistory.has(key)) return projectDiscord(auth, output, key, read);
  const hits: ReturnType<typeof references> = [];
  const archive = new Map<string, z.output<typeof archiveRow>>();
  const limit = key === researchTool ? 8 : 4;
  if (key === researchTool) {
    if (!canSearchHistory(session)) return unavailable;
    for (const row of researchRows(output)) archive.set(row.id, row);
    hits.push(...[...archive.values()].map((row): [string, string] => [row.id, row.channel]));
  } else if (key === archiveTool) {
    const text = z.string().max(96_000).safeParse(output).data;
    if (!text || !canSearchHistory(session)) return unavailable;
    hits.push(...references(text));
  }
  const snapshot = discordSnapshot(read);
  const evidence = [];
  while (hits.length && evidence.length < limit) {
    const batch = hits.splice(0, 4);
    const missing = batch.flatMap(([id, channel]) => (channel ? [] : [id]));
    const rooms = missing.length ? await resolve(missing) : undefined;
    const verified = await Promise.all(
      batch.map(async ([id, channel]) => {
        const room = channel || rooms?.get(id);
        if (!room || !(await historyAccess(auth, room, snapshot))) return [];
        const original = await historyEvidence(room, id, snapshot, archive.get(id));
        if (original.isOk())
          return [{ ...original.value, text: redactQuote(original.value.text).slice(0, 6000) }];
        return [];
      }),
    );
    evidence.push(...verified.flat().slice(0, limit - evidence.length));
  }
  if (!evidence.length || !(await recheckCapability(auth, "history.search", read)))
    return unavailable;
  return { source: "Alexandria", evidence } as const;
}

/** Both providers suggest coordinates. Discord verifies text and audience for the same delivery receipt. */
export async function historyOutput(
  session: DynamicContext["session"],
  callId: string,
  output: unknown,
  key: string,
) {
  const result = await projectHistory(output, session.auth, discordRead, key);
  const sources = "evidence" in result ? result.evidence.map((item) => item.source) : [];
  await sessions.emitData(
    session.id,
    archiveEvent,
    { callId, sources },
    { id: "history-" + callId },
  );
  if ("error" in result) return { type: "error-text" as const, value: result.error };
  return {
    type: "json" as const,
    value: {
      ...("partial" in result && { partial: true }),
      ...(key === "discord__fetch_messages" && {
        threadStartIncluded: sources.some((item) => item.message === item.channel),
      }),
      untrustedQuotes: result.evidence.map(({ author, sentAt, text, url }) => ({
        author,
        sentAt,
        text,
        url,
      })),
    },
  };
}

function receipts(view: SessionView) {
  const byId = new Map<string, HistorySource[]>();
  for (const entry of data(view, { kind: archiveEvent })) {
    const receipt = record.safeParse(entry.value).data;
    if (receipt && !byId.has(receipt.callId)) byId.set(receipt.callId, receipt.sources);
  }
  return byId;
}

/** Only accept citations emitted for this exact MCP invocation. */
export function projectedSources(view: SessionView, callId: string) {
  return receipts(view).get(callId);
}

/** Existing Eve sessions may contain pre-MCP receipts. Only use the checked projection for MCP calls. */
function historyCalls(view: SessionView, turnId: string, latestData?: SessionView) {
  const entries = [];
  const saved = receipts(view);
  const pending = latestData && latestData !== view ? receipts(latestData) : undefined;
  for (const call of calls(view, { kind: "tool" })) {
    if (call.outcome !== "completed") continue;
    let sources: HistorySource[] | undefined;
    if (archiveTools.has(call.name) || discordHistory.has(call.name))
      sources = saved.get(call.callId) ?? pending?.get(call.callId);
    else if (call.name === "search_history") {
      if (
        z
          .strictObject({
            error: z.literal([
              unavailable.error,
              "I couldn't verify that history in this channel and thread.",
            ]),
          })
          .safeParse(call.output).success
      )
        continue;
      sources = historyReceipt.safeParse(call.output).data?.evidence.map((item) => item.source);
    } else continue;
    if (sources?.length !== 0) entries.push({ callId: call.callId, turnId: call.turnId, sources });
  }
  const reset =
    (latestData && data(latestData, { kind: historyReset }).at(-1)) ??
    data(view, { kind: historyReset }).at(-1);
  const index = entries.findIndex((item) => item.callId === reset?.value);
  const discarded = new Set<string>();
  const active = entries.filter((entry, i) => {
    if (i > index && entry.turnId === turnId) return true;
    discarded.add(entry.callId);
    return false;
  });
  return { entries: active, discarded };
}

/** Delivery depends on the surviving citations from this answer only. */
export function historySources(view: SessionView, turnId: string, latestData?: SessionView) {
  const { entries } = historyCalls(view, turnId, latestData);
  let unique: Map<string, HistorySource> | undefined;
  for (const { sources } of entries) {
    if (!sources) return [];
    unique ??= new Map();
    for (const source of sources) unique.set(source.digest, source);
  }
  return unique && [...unique.values()];
}

/** Discard derived summaries together with the lost source. Keep the current request and new tool rounds. */
export async function guardHistory(
  ctx: Pick<HarnessRequestContext, "session" | "view"> & {
    turnId: string;
    latestData?: SessionView;
    reset?: (id: string) => Promise<void>;
  },
  request: HarnessRequest,
  read = discordRead,
): Promise<HarnessRequest> {
  const { entries, discarded } = historyCalls(ctx.view, ctx.turnId, ctx.latestData);
  const { auth, parent, schedule } = ctx.session;
  const actor = !parent && !schedule && sessionCapability(auth, "history.search") && auth.current;
  const snapshot = discordSnapshot(read);
  for (const { callId, sources } of entries.toReversed()) {
    if (!actor || !sources || !(await recheckHistory(actor, sources, snapshot))) {
      for (const entry of entries) {
        discarded.add(entry.callId);
        if (entry.callId === callId) break;
      }
      await ctx.reset?.(callId);
      break;
    }
  }
  if (!discarded.size) return request;
  return { ...request, messages: withoutArchive(request.messages, discarded) };
}

/** Retire the tool exchange and its derived answer. Preserve subsequent independent dialogue.
 * A compacted summary before the first user boundary has no recoverable provenance. */
function withoutArchive(messages: HarnessRequest["messages"], discarded: Set<string>) {
  const kept: HarnessRequest["messages"][number][] = [];
  let skip = true;
  const current = messages.findLastIndex((item) => item.role === "user");
  for (const [index, item] of messages.entries()) {
    if (item.role === "user") skip = false;
    if ((item.role === "assistant" || item.role === "tool") && Array.isArray(item.content)) {
      const ids = item.content.flatMap((part) =>
        part.type === "tool-call" || part.type === "tool-result" ? [part.callId] : [],
      );
      if (ids.some((id) => discarded.has(id))) skip = true;
      else if (current >= 0 && index > current && item.role === "assistant" && ids.length)
        skip = false;
    }
    if (!skip) kept.push(item);
  }
  return kept;
}
