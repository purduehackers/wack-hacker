/** @fileoverview Validate organizer archive requests and return redacted source material to the root agent. */
import { UpstreamError } from "@repo/shared/errors";
import { discordSnowflake as snowflake } from "@repo/shared/formats";
import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { env } from "../env.ts";
import { authorizeCoreTool, coreToolFailure, isCoreToolVisible } from "../lib/policy/core-tools.ts";
import { redactProviderText } from "../lib/policy/provider-redaction.ts";
import { guardToolExecution } from "../lib/serialization.ts";

const text = z.string().trim().min(1).max(400);
const fragments = z.array(text).min(1).max(8);
const name = z.string().trim().min(2).max(80);
const lead = z
  .strictObject({
    text: text.optional(),
    anchors: z.array(snowflake).min(1).max(8).optional(),
    open: snowflake.optional(),
    around: snowflake.optional(),
    author: snowflake.optional(),
    authorOf: snowflake.optional(),
    authorName: name.optional(),
    mentions: snowflake.optional(),
    channel: snowflake.optional(),
    channelOf: snowflake.optional(),
    channelName: name.optional(),
    all: fragments.optional(),
    any: fragments.optional(),
    kind: z.enum(["body", "ocr", "embed", "forwarded_snapshot"]).optional(),
    path: text.optional(),
    since: z.iso.date().optional(),
    until: z.iso.date().optional(),
    sort: z.enum(["match", "old", "new"]).optional(),
  })
  .refine(
    (q) =>
      (!q.since || !q.until || q.since < q.until) &&
      !(q.author && q.authorOf) &&
      !(q.channel && q.channelOf) &&
      !(q.path && !q.open) &&
      !((q.all || q.any) && (q.text || q.anchors)) &&
      !(q.open && q.around) &&
      (!(q.open || q.around) ||
        Object.keys(q).every((k) => ["kind", "open", "around", "path"].includes(k))),
  );

export const archiveInput = z
  .strictObject({
    question: text.optional(),
    lead: lead.optional(),
    action: z
      .enum(["investigate", "search", "lexical", "discover", "context", "related"])
      .optional(),
    sql: z.string().trim().min(1).max(12_288).optional(),
    semantic: text.optional(),
  })
  .refine((q) => {
    if (q.sql) return !q.question && !q.action && !q.lead;
    if (!q.question || q.semantic) return false;
    if (!q.action || q.action === "investigate") return true;
    return (
      !q.lead &&
      ((q.action !== "context" && q.action !== "related") ||
        snowflake.safeParse(q.question).success)
    );
  });

const response = z.strictObject({ result: z.string().max(24_000) });

const service = "Alexandria";

/** The archive accepts one investigation, follow-up, or read-only SQL query per request. */
export async function queryArchive(
  { question, lead: next, sql, semantic, action }: z.output<typeof archiveInput>,
  signal: AbortSignal,
) {
  const token = env.ALEXANDRIA_WACK_TOKEN;
  if (!token)
    return Result.err(
      new UpstreamError({ service, status: 503, detail: "integration is not configured" }),
    );
  const input = sql
    ? { action: "sql", value: sql, semantic }
    : { action: action ?? "investigate", value: question, lead: next };
  const query = await Result.tryPromise({
    try: async () => {
      const res = await fetch("https://ph-organizer-sync.vercel.app/api/query", {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          input.action === "investigate" ? { ...input, botId: env.DISCORD_BOT_CLIENT_ID } : input,
        ),
        signal: AbortSignal.any([signal, AbortSignal.timeout(75_000)]),
      });
      if (!res.ok)
        return Result.err(
          new UpstreamError({ service, status: res.status, detail: "Archive unavailable" }),
        );
      const parsed = response.safeParse(await res.json());
      if (!parsed.success)
        return Result.err(new UpstreamError({ service, status: 502, detail: "invalid response" }));
      const result = redactProviderText(parsed.data.result);
      return Result.ok(
        sql && !result.startsWith('["source"')
          ? ({ ok: false, error: result } as const)
          : ({ source: service, result } as const),
      );
    },
    catch: () =>
      new UpstreamError({ service, status: 502, detail: "could not read archive results" }),
  });
  return Result.flatten(query);
}

export default defineDynamic((ctx) => {
  if (ctx.session.parent || !isCoreToolVisible("alexandria", ctx.session.auth.current))
    return wireNull;
  return defineTool({
    availableInSubagents: false,
    description:
      "Search the organizer archive directly. Start with question alone. Check firsthand outcomes and later examples before answering. Load the alexandria skill for follow-up leads and citations. Actions search, lexical and discover take text, context and related take a message ID as question. For read-only SQL provide sql and optional semantic instead.",
    inputSchema: archiveInput,
    execute: async (input, toolCtx) =>
      guardToolExecution(async () => {
        const authorization = await authorizeCoreTool("alexandria", toolCtx);
        if (!authorization.allowed) return authorization.output;
        const answer = await queryArchive(input, toolCtx.abortSignal);
        return Result.isError(answer) ? coreToolFailure(service, answer.error) : answer.value;
      }),
  });
});
