/** @fileoverview Expose production adapters as deferred Eve tools under the current Discord role. */

import { Err, Ok, Result } from "better-result";
import { defineDynamic, defineTool, type ToolContext } from "eve/tools";
import { z, json as jsonType } from "zod";

import { canDisclose, sessionCapability } from "../../lib/access.ts";
import { actionStore } from "../../lib/actions.ts";
import {
  operatorAllowed,
  operationRequest,
  requester,
  approved,
  rejected,
} from "../lib/providers/authorization.ts";
import {
  operations,
  configured,
  permission,
  withheld,
  type Operation,
} from "../lib/providers/catalog.ts";
import { discordOperations } from "../lib/providers/discord.ts";
import {
  projectProviderOutput,
  redactProviderText,
} from "../lib/providers/lib/policy/provider-redaction.ts";
import { receipt } from "../lib/providers/receipt.ts";
import { packagedTools } from "../lib/providers/stdio.ts";

async function invoke(op: Operation, input: unknown, ctx: ToolContext) {
  const output = await op.spec.execute(input, ctx);
  if (output instanceof Err)
    return Result.err(redactProviderText(String(output.error)).slice(0, 450));
  const data = output instanceof Ok ? output.value : output;
  if (z.object({ ok: z.literal(false) }).safeParse(data).success)
    return Result.err(redactProviderText("The provider did not confirm this request."));
  return Result.ok(projectProviderOutput(data, op.name));
}

async function execute(op: Operation, input: unknown, ctx: ToolContext) {
  const scope = requester(ctx.session, op);
  const failure = { error: "Could not verify this operation." };
  if (!scope || ctx.abortSignal.aborted) return failure;
  const check = (actor: string) => operatorAllowed(op, scope, actor);
  if (op.spec.access.risk === "read") {
    if (!(await check(scope.owner))) return failure;
    const output = await Result.tryPromise(() => invoke(op, input, ctx));
    if (
      permission(op) === "organization.read" &&
      !canDisclose(ctx.session.auth.current, "organizers")
    )
      return { error: withheld };
    if (Result.isError(output)) return failure;
    return Result.isOk(output.value) ? output.value.value : { error: output.value.error };
  }
  const store = actionStore();
  if (!store) return failure;
  const ids = { sessionId: ctx.session.id, turnId: ctx.session.turn.id, callId: ctx.callId };
  const bound = await store.read(ids);
  if (Result.isError(bound)) return failure;
  const { interactionId, expiresAt } = bound.value;
  const json = jsonType().safeParse(input);
  if (!json.success) return failure;
  const proposal = operationRequest(op, scope, json.data, { ...ids, interactionId, expiresAt });
  let response: Awaited<ReturnType<typeof invoke>> | undefined;
  const outcome = await store.dispatch(proposal, check, async () => {
    if (ctx.abortSignal.aborted) return { status: "failed" };
    response = await invoke(op, input, ctx);
    return Result.isOk(response) ? receipt(op, response.value, input) : { status: "unknown" };
  });
  if (Result.isError(outcome)) return failure;
  return {
    status: outcome.value.status,
    evidence: outcome.value.providerReceipt?.split(":")[1],
    result: response?.unwrapOr("No verified output"),
  };
}

function integration(op: Operation) {
  return defineTool({
    deferred: true,
    description: op.spec.description,
    inputSchema: op.spec.input,
    approval: {
      async request({ session, abortSignal }) {
        const scope = requester(session, op);
        if (!scope || abortSignal.aborted || !configured(op)) return "denied";
        if (op.spec.access.risk === "read") return "not-applicable";
        return actionStore() && (await operatorAllowed(op, scope, scope.owner))
          ? "user-approval"
          : "denied";
      },
      async response(ctx) {
        return Result.isOk(await approved(ctx)) ? { status: "allowed" } : rejected;
      },
    },
    execute: (input, ctx) => execute(op, input, ctx),
  });
}

export default defineDynamic(async ({ session }) => {
  if (session.parent || session.schedule) return {};
  const visible = new Map<string, boolean>();
  const entries = [];
  for (const op of operations.values()) {
    const name = permission(op);
    if (!visible.has(name)) visible.set(name, sessionCapability(session.auth, name));
    if (visible.get(name) && configured(op)) entries.push([op.key, integration(op)] as const);
  }
  if (visible.get("organization.read") || visible.get("organization.write")) {
    const [discord, notion, sentry] = await Promise.all([
      discordOperations(),
      packagedTools("notion"),
      packagedTools("sentry"),
    ]);
    for (const op of [...discord.values(), ...notion, ...sentry]) {
      if (visible.get(permission(op))) entries.push([op.key, integration(op)] as const);
    }
  }
  return Object.fromEntries(entries);
});
