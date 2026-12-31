/** @fileoverview Keep MCP discovery in Eve and bind writes to Wack's Discord approval. */

import { Result } from "better-result";
import {
  defineMcpClientConnection,
  type DynamicContext,
  type McpClientConnectionDefinition,
} from "eve/connections";
import type { SessionAuthContext } from "eve/context";
import { calls } from "eve/events";
import { z, json as jsonType } from "zod";

import { canDisclose, sessionCapability } from "../../../lib/access.ts";
import { actionStore, type ActionStore } from "../../../lib/actions.ts";
import type { Call } from "../../../lib/approvals.ts";
import { subject, wireNull, type Subject } from "../../../lib/wire.ts";
import { historyOutput } from "../alexandria.ts";
import { publicCalendar } from "../calendar.ts";
import {
  approved,
  editRequest,
  operatorAllowed,
  operatorDecision,
  operationRequest,
  operationFacts,
  rejected,
  requester,
} from "./authorization.ts";
import { configured, permission, type OperationInfo } from "./catalog.ts";
import { mediaTools } from "./discord.ts";
import { remote } from "./policy.ts";
import { receipt } from "./receipt.ts";
import { reviewPayload } from "./review.ts";
import { providerOutput, validScope } from "./scope.ts";

const failure = {
  type: "error-text" as const,
  value: "The provider did not confirm the result.",
};
type Server = Pick<McpClientConnectionDefinition, "url" | "description" | "auth"> & {
  headers?: Record<string, string>;
  token?: string | undefined;
};
const args = z.record(z.string(), jsonType());

async function reserveEdit(op: OperationInfo, scope: Subject, input: z.JSONType, call: Call) {
  const store = actionStore();
  if (!store) return "denied" as const;
  const check = (actor: string) => operatorAllowed(op, scope, actor, undefined, input);
  const proposal = await editRequest(store, op, scope, input, { call, check });
  return proposal.isOk() && "reserved" in (await store.claim(proposal.value, check))
    ? ("approved" as const)
    : ("denied" as const);
}

/** Only publish tools this Discord session can actually use. */
export function connection(
  { session, turn, view }: Pick<DynamicContext, "session" | "turn" | "view">,
  domain: string,
  server: Server,
) {
  if (session.schedule || session.parent) return wireNull;
  const allow = methods(session, domain);
  // Eve can project a result before the current call appears in its event snapshot.
  const reads = new Set<string>();

  const { token, auth, headers, url, description } = server;
  if (!allow.length || (!token && !auth && !headers)) return wireNull;
  const credentials = token ? { getToken: async () => ({ token }) } : auth;
  return defineMcpClientConnection({
    description,
    url,
    instanceKey: [domain, url, session.auth.current?.attributes.organizer].join(":"),
    protocolVersionDiscovery: false,
    tools: { allow },
    ...(credentials && { auth: credentials }),
    headers(ctx) {
      const id = ctx.approval?.responder.attributes.approvalAction;
      const values = new Map(Object.entries(headers ?? {}));
      const action = z.string().safeParse(id).data;
      if (action) values.set("Idempotency-Key", action);
      return Object.fromEntries(values);
    },
    approval: {
      async request(call) {
        const op = remote.get(call.toolName);
        const input = args.safeParse(call.toolInput).data;
        const scope = op && requester(call.session, op);
        if (
          !scope ||
          !op ||
          !input ||
          op.domain !== domain ||
          !allow.includes(op.name) ||
          call.abortSignal.aborted
        )
          return "denied";
        const decision = await operatorDecision(op, scope, scope.owner, undefined, input);
        if (decision === "deny" || !(await validScope(op, input, scope, call.abortSignal)))
          return "denied";
        if (decision === "allow" && operationFacts(op, input).effect === "edit") {
          return reserveEdit(op, scope, input, {
            sessionId: call.session.id,
            turnId: call.session.turn.id,
            callId: call.callId,
          });
        }
        if (decision === "allow") {
          if (op.spec.access.risk !== "read") reads.add(call.callId);
          return "approved";
        }
        return actionStore() ? "user-approval" : "denied";
      },
      async response(ctx) {
        const verdict = await approved(ctx);
        if (Result.isError(verdict)) return rejected;
        const binding = verdict.value;
        if (ctx.response.decision === "deny") return { status: "allowed" };
        const { principal, toolName, toolInput } = ctx.request;
        const op = remote.get(toolName);
        const input = args.safeParse(toolInput).data;
        const scope = subject.safeParse(
          principal && {
            source: ctx.session.turn.metadata?.source,
            owner: principal.principalId,
            parent: principal.attributes.channelId,
            thread: principal.attributes.threadId,
            organizer: principal.attributes.organizer === "true",
          },
        ).data;
        if (
          !scope ||
          !op ||
          op.domain !== domain ||
          !allow.includes(op.name) ||
          !input ||
          !(await validScope(op, input, scope, AbortSignal.timeout(8000)))
        )
          return rejected;
        const draft = await reviewPayload(op, input);
        if (draft.isErr()) return rejected;
        const id = await binding.store.claim(
          operationRequest(op, scope, draft.value, binding.ids),
          (actor) => operatorAllowed(op, scope, actor, undefined, input),
        );
        return "reserved" in id ? { status: "allowed" } : rejected;
      },
    },
    toolCall: projection({ session, turn, view }, domain, reads),
  });
}

/** Persist the provider acknowledgement before returning any write result to Eve. */
export async function finishWrite(
  store: ActionStore,
  call: Call,
  op: OperationInfo,
  output: unknown,
  input: unknown,
) {
  const value = providerOutput(op, output);
  const evidence = Result.isOk(value)
    ? receipt(op, op.domain === "cms" ? value.value : output, input)
    : undefined;
  const result = await store.finishConnection(call, evidence);
  return { value, result };
}

function projection(
  { session, turn, view }: Pick<DynamicContext, "session" | "turn" | "view">,
  domain: string,
  reads: Set<string>,
): NonNullable<McpClientConnectionDefinition["toolCall"]> {
  return {
    async toModelOutput(output, ctx) {
      const key = ctx.toolName.includes("__") ? ctx.toolName : domain + "__" + ctx.toolName;
      const op = remote.get(key);

      const auth = session.auth.current;
      if (!op || op.domain !== domain || !auth) return failure;
      if (permission(op) === "history.search")
        return historyOutput(session, ctx.callId, output, key);
      const input =
        turn &&
        calls(view, { turnId: turn.id }).find(
          (call) => call.callId === ctx.callId && call.name === op.key,
        )?.input;
      if (reads.delete(ctx.callId) || operationFacts(op, input).effect === "read")
        return ctx.defaultModelOutput(readEvidence(op, auth, providerOutput(op, output)));
      const store = actionStore();
      if (!turn || !store) return failure;
      const { value, result } = await finishWrite(
        store,
        { sessionId: session.id, turnId: turn.id, callId: ctx.callId },
        op,
        output,
        input,
      );
      if (Result.isOk(result) && result.value.status === "failed")
        return {
          type: "error-text",
          value: "The provider rejected or cancelled this operation.",
        };
      if (
        op.domain === "hunter" &&
        result.isOk() &&
        result.value.status === "unknown" &&
        value.isOk()
      )
        return ctx.defaultModelOutput({ result: value.value, save: "unconfirmed" });
      if (Result.isError(result) || result.value.status !== "confirmed") return failure;
      if (Result.isOk(value))
        return ctx.defaultModelOutput({
          evidence: result.value.providerReceipt?.split(":")[1],
          result: value.value,
        });
      return failure;
    },
  };
}

function readEvidence(
  op: OperationInfo,
  auth: SessionAuthContext,
  result: ReturnType<typeof providerOutput>,
) {
  if (op.key === "discord__list_events" && !canDisclose(auth, "organizers"))
    return publicCalendar(result.unwrapOr(undefined), new Date());
  return result.unwrapOr({ error: "Provider data unavailable." });
}

function methods(session: DynamicContext["session"], domain: string) {
  const allow: string[] = [];
  const visible = new Map<string, boolean>();
  for (const key of remote.keys()) {
    if (!key.startsWith(domain + "__")) continue;
    const op = remote.get(key);
    if (!op || !configured(op)) continue;
    const name = permission(op);
    if (!visible.has(name)) visible.set(name, sessionCapability(session.auth, name));
    if (!visible.get(name)) continue;
    if (domain === "discord" && mediaTools.has(op.name)) continue;
    allow.push(op.name);
  }
  return allow;
}
