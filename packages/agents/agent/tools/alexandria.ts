import { UpstreamError } from "@repo/shared/errors";
import { discordSnowflake as snowflake } from "@repo/shared/formats";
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

export default defineDynamic({
  events: {
    "turn.started": (_event, ctx) => {
      if (!isCoreToolVisible("alexandria", ctx.session.auth.current)) return undefined;
      return defineTool({
        description:
          "Search the organizer archive directly. Start with question alone. Check firsthand outcomes and later examples before answering. Load the alexandria skill for follow-up leads and citations. Actions search, lexical and discover take text, context and related take a message ID as question. For read-only SQL provide sql and optional semantic instead.",
        inputSchema: archiveInput,
        execute: async ({ question, lead: next, sql, semantic, action }, toolCtx) =>
          guardToolExecution(async () => {
            const authorization = await authorizeCoreTool("alexandria", toolCtx);
            if (!authorization.allowed) return authorization.output;
            const input = sql
              ? { action: "sql", value: sql, semantic }
              : { action: action ?? "investigate", value: question, lead: next };
            try {
              const res = await fetch("https://ph-organizer-sync.vercel.app/api/query", {
                method: "POST",
                redirect: "error",
                headers: {
                  Authorization: `Bearer ${env.ALEXANDRIA_WACK_TOKEN}`,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify(
                  input.action === "investigate"
                    ? { ...input, botId: env.DISCORD_BOT_CLIENT_ID }
                    : input,
                ),
                signal: AbortSignal.any([toolCtx.abortSignal, AbortSignal.timeout(75_000)]),
              });
              if (!res.ok)
                throw new UpstreamError({
                  service: "Alexandria",
                  status: res.status,
                  detail: "Archive unavailable",
                });

              const result = redactProviderText(response.parse(await res.json()).result);
              if (sql && !result.startsWith('["source"')) return { ok: false, error: result };
              return { source: "Alexandria", result };
            } catch (cause) {
              return coreToolFailure("Alexandria", cause);
            }
          }),
      });
    },
  },
});
