/**
 * @fileoverview Keep Discord work on the deployment that owns its Eve session.
 * A missing record allows direct access only before routing starts. A malformed
 * record or failed lookup never authorizes fallback to a different deployment.
 */
import {
  EXECUTION_GENERATION_HEADER,
  executionIdentitySchema,
  executionProbeSchema,
  sameExecutionBinding,
  type ConversationStore,
  type ExecutionBinding,
  type ExecutionIdentity,
} from "@repo/shared/conversations";
import { discordSnowflake } from "@repo/shared/formats";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

const addressSchema = z.strictObject({ continuationKey: discordSnowflake });

class ExecutionUnavailable extends TaggedError("ExecutionUnavailable")<{
  message: string;
  status: number;
}> {}

function unavailable(message: string, status = 409) {
  return new ExecutionUnavailable({ message, status });
}

function denied(error: ExecutionUnavailable) {
  return Response.json(
    { ok: false, tag: error._tag, message: error.message },
    { status: error.status },
  );
}

interface BridgeOptions {
  readonly store: {
    readonly executions: Pick<ConversationStore["executions"], "read" | "dispatch">;
    readonly deliveries: Pick<ConversationStore["deliveries"], "readStrict">;
  };
  readonly identity: () => ExecutionIdentity | undefined;
  readonly requireRouting: boolean;
}

type BindingResult = Result<ExecutionBinding | undefined, ExecutionUnavailable>;

/** Use a local ID only when the process runs outside Vercel. */
export function executionIdentity(input: {
  readonly deploymentId: string | undefined;
  readonly localId: string | undefined;
  readonly projectId: string | undefined;
  readonly hosted: boolean;
  readonly sandbox: ExecutionIdentity["sandbox"];
}): ExecutionIdentity | undefined {
  return executionIdentitySchema.safeParse({
    id: input.hosted ? input.deploymentId : (input.deploymentId ?? input.localId),
    projectId: input.projectId,
    runtime: "eve-1.30.0",
    sandbox: input.sandbox,
  }).data;
}

async function probeExecution(
  deps: BridgeOptions,
  request: Request,
  resolveSession: (key: string) => Promise<{ readonly id: string } | undefined>,
) {
  const identity = deps.identity();
  if (!identity) return denied(unavailable("Execution identity is not configured", 503));
  const body = await Result.tryPromise(() => request.json());
  const key = addressSchema.safeParse(body.unwrapOr(undefined)).data?.continuationKey;
  if (!key) return denied(unavailable("Invalid continuation address", 400));
  const lookup = await Result.tryPromise({
    try: () => Promise.all([resolveSession(key), deps.store.deliveries.readStrict(key)]),
    catch: () => unavailable("Cannot establish conversation ownership", 503),
  });
  if (Result.isError(lookup)) return denied(lookup.error);
  const [session, held] = lookup.value;
  if (Result.isError(held)) return denied(unavailable("Unreadable active delivery", 503));
  if (held.value?.sessionId && held.value.sessionId !== session?.id)
    return denied(unavailable("Active delivery and continuation ownership disagree", 503));
  const reply = executionProbeSchema.safeParse({
    ok: true,
    protocol: "session-affinity-v1",
    identity,
    sessionId: session?.id,
  });
  if (!reply.success) return denied(unavailable("Invalid execution session", 503));
  return Response.json(reply.data);
}

function authenticate(
  deps: BridgeOptions,
  request: Request,
  binding: ExecutionBinding | undefined,
): BindingResult {
  const generation = request.headers.get(EXECUTION_GENERATION_HEADER);
  if (!binding) {
    if (!deps.requireRouting && generation === null) return Result.ok(undefined);
    return Result.err(unavailable("Missing execution binding"));
  }
  const identity = deps.identity();
  if (
    !identity ||
    binding.generation !== generation ||
    binding.identity.id !== identity.id ||
    binding.identity.projectId !== identity.projectId ||
    binding.identity.runtime !== identity.runtime ||
    binding.identity.sandbox !== identity.sandbox
  )
    return Result.err(unavailable("Wrong execution deployment or generation"));
  return Result.ok(binding);
}

/** The ingress bearer authenticates the bot. These checks authenticate the destination. */
export function createExecutionBridge(deps: BridgeOptions) {
  const { executions } = deps.store;

  async function guard(
    request: Request,
    continuationKey: string,
    dispatchId?: string,
  ): Promise<BindingResult> {
    const lookup = await Result.tryPromise({
      try: () =>
        Promise.all([
          executions.read(continuationKey),
          dispatchId === undefined ? undefined : executions.dispatch(dispatchId),
        ]),
      catch: () => unavailable("Cannot read execution binding", 503),
    });
    if (Result.isError(lookup)) return Result.err(lookup.error);
    const [current, pin] = lookup.value;
    if (Result.isError(current) || (pin && Result.isError(pin)))
      return Result.err(unavailable("Unreadable execution binding", 503));
    if (
      pin &&
      (current.value || pin.value) &&
      (!current.value || !pin.value || !sameExecutionBinding(current.value, pin.value))
    )
      return Result.err(unavailable("Dispatch and conversation ownership disagree"));
    return authenticate(deps, request, current.value);
  }

  /** A completed chart stays on the original dispatch even if the conversation resets. */
  async function guardArtifact(
    request: Request,
    dispatchId: string,
    continuationKey: string,
  ): Promise<BindingResult> {
    const pin = await Result.tryPromise({
      try: () => executions.dispatch(dispatchId),
      catch: () => unavailable("Cannot read artifact binding", 503),
    });
    if (Result.isError(pin)) return Result.err(pin.error);
    if (Result.isError(pin.value))
      return Result.err(unavailable("Unreadable artifact binding", 503));
    if (pin.value.value) return authenticate(deps, request, pin.value.value);
    // A direct-mode server must refuse an unpinned file in a previously routed conversation.
    return guard(request, continuationKey, dispatchId);
  }

  async function guardTask(
    request: Request,
    task: {
      readonly continuationKey: string;
      readonly dispatchId: string;
      readonly sessionId: string;
    },
  ): Promise<BindingResult> {
    const result = await guard(request, task.continuationKey, task.dispatchId);
    if (Result.isError(result)) return result;
    if (result.value && result.value.sessionId !== task.sessionId)
      return Result.err(unavailable("Task belongs to another session"));
    return result;
  }

  return { probe: probeExecution.bind(undefined, deps), guard, guardArtifact, guardTask };
}
