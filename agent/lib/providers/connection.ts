/** @fileoverview Keep MCP discovery in Eve and bind writes to Wack's Discord approval. */
import { Result } from "better-result";
import {
  defineMcpClientConnection,
  type DynamicContext,
  type McpClientConnectionDefinition,
} from "eve/connections";
import { z, json as jsonType } from "zod";

import { sessionCapability } from "../../../shared/access.ts";
import { subject, wireNull } from "../../../shared/wire.ts";
import { actionStore } from "../actions.ts";
import {
  approved,
  operatorAllowed,
  operationRequest,
  rejected,
  requester,
} from "./authorization.ts";
import { configured, permission } from "./catalog.ts";
import { mediaTools } from "./discord.ts";
import { remote } from "./policy.ts";
import { receipt } from "./receipt.ts";
import { providerOutput, validScope } from "./scope.ts";

const failure = {
  type: "error-text" as const,
  value: "The provider did not confirm the result. Do not repeat a write.",
};
type Server = Pick<McpClientConnectionDefinition, "url" | "description" | "auth"> & {
  headers?: Record<string, string>;
  token?: string | undefined;
};
const args = z.record(z.string(), jsonType());

/** Only publish tools this Discord session can actually use. */
export function connection({ session, turn }: DynamicContext, domain: string, server: Server) {
  if (session.schedule || session.parent || !sessionCapability(session.auth, "organization.read"))
    return wireNull;
  const allow = methods(session, domain);

  const { token, auth, headers, url, description } = server;
  if (!allow.length || (!token && !auth && !headers)) return wireNull;
  const credentials = token ? { getToken: async () => ({ token }) } : auth;
  return defineMcpClientConnection({
    description,
    url,
    instanceKey: domain + ":" + url,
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
          call.abortSignal.aborted ||
          !(await operatorAllowed(op, scope, scope.owner)) ||
          !(await validScope(op, input, scope, call.abortSignal))
        )
          return "denied";
        if (permission(op) === "organization.read")
          return call.toolAnnotations?.destructiveHint && op.key !== "vercel__artifact_query"
            ? "denied"
            : "approved";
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
          !scope?.organizer ||
          !op ||
          op.domain !== domain ||
          !allow.includes(op.name) ||
          !input ||
          !(await validScope(op, input, scope, AbortSignal.timeout(8000)))
        )
          return rejected;
        const id = await binding.store.claim(
          operationRequest(op, scope, input, binding.ids),
          (actor) => operatorAllowed(op, scope, actor),
        );
        return "reserved" in id ? { status: "allowed" } : rejected;
      },
    },
    toolCall: {
      async toModelOutput(output, ctx) {
        const key = ctx.toolName.includes("__") ? ctx.toolName : domain + "__" + ctx.toolName;
        const op = remote.get(key);

        if (!op || op.domain !== domain) return failure;
        const value = providerOutput(op, output);
        if (permission(op) === "organization.write") {
          const result =
            turn &&
            (await actionStore()?.finishConnection(
              { sessionId: session.id, turnId: turn.id, callId: ctx.callId },
              Result.isOk(value) ? receipt(op, domain === "cms" ? value.value : output) : undefined,
            ));
          if (!result || Result.isError(result) || result.value.status !== "confirmed")
            return failure;
        }
        return Result.isError(value) ? failure : ctx.defaultModelOutput(value.value);
      },
    },
  });
}

function methods(session: DynamicContext["session"], domain: string) {
  const allow: string[] = [];
  const write = sessionCapability(session.auth, "organization.write");
  for (const key of remote.keys()) {
    if (!key.startsWith(domain + "__")) continue;
    const op = remote.get(key);
    if (!op || !configured(op) || (!write && permission(op) === "organization.write")) continue;
    if (domain === "discord" && mediaTools.has(op.name)) continue;
    allow.push(op.name);
  }
  return allow;
}
