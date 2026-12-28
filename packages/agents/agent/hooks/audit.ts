/**
 * @fileoverview Audit root tool requests and outcomes. Publish to Discord only after
 * the audit store accepts the row. Keep result payloads out of both destinations.
 */
import { AuditDecision } from "@repo/shared/db/enums";
import { serializeError } from "@repo/shared/errors";
import { Result } from "better-result";
import { call, callOutputSource, type CallSettledData } from "eve/events";
import { defineHook, type HookContext } from "eve/hooks";
import { z } from "zod";

import { CORE_TOOL_DESCRIPTORS } from "../lib/descriptors.ts";
import { publishAuditEntry } from "../lib/policy/audit-feed.ts";
import { redactAuditInput } from "../lib/policy/audit.ts";
import { requirePrincipal } from "../lib/policy/principal.ts";
import { getAuditStore } from "../lib/policy/stores.ts";
import { RiskLevel } from "../lib/policy/types.ts";
import type { JsonValue } from "../lib/serialization.ts";
import { hookEventId } from "../lib/telemetry.ts";

const auditedTools = {
  ...CORE_TOOL_DESCRIPTORS,
  schedule_task: { risk: RiskLevel.Write },
  cancel_task: { risk: RiskLevel.Write },
  list_scheduled_tasks: { risk: RiskLevel.Read },
} as const;
type AuditedTool = keyof typeof auditedTools;

function isAuditedTool(value: string): value is AuditedTool {
  return Object.hasOwn(auditedTools, value);
}

const toolFailureSchema = z.looseObject({ ok: z.literal(false) });
const toolPolicyFailureSchema = toolFailureSchema.extend({
  error: z.looseObject({ tag: z.enum(["Forbidden", "Unauthenticated"]) }),
});
const usernameSchema = z.string().trim().min(1).max(64);
const linkSchema = z.object({ slug: z.string().optional() });

/** Keep archive queries, chart data, signed attachment URLs and link destinations out of the audit trail. */
function protectInput(tool: AuditedTool, input: JsonValue): JsonValue {
  if (tool === "alexandria" || tool === "render_chart" || tool === "publish_artifact")
    return "[redacted]";
  if (tool !== "create_phack_link") return input;
  const parsed = linkSchema.safeParse(input);
  return parsed.success
    ? { slug: parsed.data.slug ?? "[generated]", destination: "[redacted]" }
    : "[redacted]";
}

function decisionFor(
  { outcome, error }: CallSettledData,
  output: JsonValue | undefined,
): AuditDecision {
  if (
    outcome === "rejected" ||
    error?.code === "TOOL_EXECUTION_DENIED" ||
    toolPolicyFailureSchema.safeParse(output).success
  ) {
    return AuditDecision.Denied;
  }
  if (outcome !== "completed" || toolFailureSchema.safeParse(output).success) {
    return AuditDecision.Failed;
  }
  return AuditDecision.Executed;
}

async function record(
  ctx: HookContext,
  tool: AuditedTool,
  decision: AuditDecision,
  input: JsonValue,
): Promise<void> {
  const { current } = ctx.session.auth;
  const principal = requirePrincipal(current);
  if (Result.isError(principal)) return;
  const { risk } = auditedTools[tool];
  const outcome = await getAuditStore().record({
    id: hookEventId(ctx),
    at: ctx.now,
    principal: principal.value,
    tool,
    risk,
    input,
    decision,
    decidedBy: principal.value.userId,
  });
  if (Result.isError(outcome)) {
    console.warn("Root action audit unavailable", serializeError(outcome.error));
    return;
  }
  await publishAuditEntry({
    tool,
    risk,
    decision,
    actorId: principal.value.userId,
    actorName: usernameSchema.safeParse(current?.attributes["username"]).data ?? "unknown",
    role: principal.value.role,
    input:
      decision === AuditDecision.Requested
        ? JSON.stringify(redactAuditInput(input), undefined, 2)
        : undefined,
  });
}

export default defineHook({
  events: {
    async "call.requested"(event, ctx) {
      const { capability, input } = event.data;
      if (capability.kind !== "tool" || !isAuditedTool(capability.name)) return;
      const protectedInput =
        input === undefined ? "[unavailable]" : protectInput(capability.name, input);
      await record(ctx, capability.name, AuditDecision.Requested, protectedInput);
    },
    async "call.settled"(event, ctx) {
      const tool = call(ctx.view, event.data.callId);
      if (tool?.kind !== "tool" || !isAuditedTool(tool.name)) return;
      const output =
        event.data.outputOf === undefined
          ? event.data.output
          : callOutputSource(ctx.view, tool.callId)?.output;
      const decision = decisionFor(event.data, output);
      await record(ctx, tool.name, decision, {
        kind: "tool-result",
        failed: decision === AuditDecision.Failed,
      });
    },
  },
});
