/** @fileoverview The retained Eve app verifies ownership before using an exact session handle. */
import {
  EXECUTION_GENERATION_HEADER,
  executionIdentitySchema,
  executionProbeSchema,
  type ConversationStore,
  type ExecutionIdentity,
} from "@repo/shared/conversations";
import { Result } from "@repo/shared/result";
import { z } from "zod";

const addressSchema = z.strictObject({ continuationKey: z.string().regex(/^\d{17,20}$/u) });

export function executionDenied(message: string, status = 409): Response {
  return Response.json({ ok: false, tag: "ExecutionUnavailable", message }, { status });
}

type Ownership = {
  readonly executions: Pick<ConversationStore["executions"], "read" | "dispatch">;
  readonly deliveries: Pick<ConversationStore["deliveries"], "readStrict">;
};

/** Local test IDs must never stand in for a missing Vercel deployment ID. */
export function legacyIdentity(input: {
  readonly VERCEL?: string | undefined;
  readonly VERCEL_PROJECT_ID?: string | undefined;
  readonly VERCEL_DEPLOYMENT_ID?: string | undefined;
  readonly AGENT_EXECUTION_ID?: string | undefined;
}): ExecutionIdentity | undefined {
  const id =
    input.VERCEL_DEPLOYMENT_ID ?? (input.VERCEL === "1" ? undefined : input.AGENT_EXECUTION_ID);
  return executionIdentitySchema.safeParse({
    id,
    projectId: input.VERCEL_PROJECT_ID,
    runtime: "eve-0.31.3",
    sandbox: "vercel-sandbox-v1",
  }).data;
}

/** A deployment outage cannot count as evidence that a conversation has no owner. */
export function createExecutionBridge(store: Ownership, identity: ExecutionIdentity | undefined) {
  async function bindingFor(request: Request, key: string, kind: "conversation" | "dispatch") {
    if (!identity) return executionDenied("execution identity is not configured", 503);
    const generation = request.headers.get(EXECUTION_GENERATION_HEADER);
    if (!generation) return executionDenied("missing execution generation");
    const lookup = await Result.tryPromise(() =>
      kind === "conversation" ? store.executions.read(key) : store.executions.dispatch(key),
    );
    if (Result.isError(lookup) || Result.isError(lookup.value))
      return executionDenied("execution binding is unreadable", 503);
    const binding = lookup.value.value;
    if (
      binding === undefined ||
      generation !== binding.generation ||
      binding.identity.id !== identity.id ||
      binding.identity.projectId !== identity.projectId ||
      binding.identity.runtime !== identity.runtime ||
      binding.identity.sandbox !== identity.sandbox
    )
      return executionDenied("this request belongs to another deployment or generation");
    return binding;
  }

  return {
    async probe(
      request: Request,
      resolveSession: (address: string) => Promise<{ readonly id: string } | undefined>,
    ) {
      if (!identity) return executionDenied("execution identity is not configured", 503);
      const body = await Result.tryPromise(() => request.json());
      if (Result.isError(body)) return executionDenied("invalid JSON", 400);
      const address = addressSchema.safeParse(body.value);
      if (!address.success) return executionDenied("invalid continuation address", 400);
      const { continuationKey } = address.data;
      const lookup = await Result.tryPromise(async () => ({
        session: await resolveSession(continuationKey),
        held: await store.deliveries.readStrict(continuationKey),
      }));
      if (Result.isError(lookup)) return executionDenied("cannot resolve execution ownership", 503);
      const { session, held } = lookup.value;
      if (Result.isError(held)) return executionDenied("existing delivery is unreadable", 503);
      if (held.value?.sessionId && held.value.sessionId !== session?.id) {
        return executionDenied("a recorded session lost its continuation ownership", 503);
      }
      const probe = executionProbeSchema.safeParse({
        ok: true,
        protocol: "session-affinity-v1",
        identity,
        sessionId: session?.id,
      });
      if (!probe.success) return executionDenied("invalid session identity", 503);
      return Response.json(probe.data);
    },
    async guard(request: Request, continuationKey: string, dispatchId?: string) {
      const binding = await bindingFor(request, continuationKey, "conversation");
      if (binding instanceof Response || dispatchId === undefined) return binding;
      const pinned = await bindingFor(request, dispatchId, "dispatch");
      if (pinned instanceof Response) return pinned;
      if (
        pinned.originHash !== binding.originHash ||
        (pinned.sessionId !== undefined && pinned.sessionId !== binding.sessionId)
      )
        return executionDenied("dispatch and continuation disagree");
      return binding;
    },
    /** Retained artifacts stay addressable by dispatch through a later explicit reset. */
    async artifact(this: void, request: Request, dispatchId: string) {
      const pinned = await bindingFor(request, dispatchId, "dispatch");
      return pinned instanceof Response ? pinned : undefined;
    },
  };
}
