/**
 * @fileoverview Bind a Discord conversation before the first enqueue.
 * The original agent owns later turns, approvals, credentials and attachments.
 * A reset advances the session generation while keeping the deployment.
 */
import {
  sameExecutionBinding,
  type ConversationStore,
  type ExecutionBinding,
} from "@repo/shared/conversations";
import { messageOf, UpstreamError } from "@repo/shared/errors";
import type {
  DeliveryPayload,
  InteractionPayload,
  RenderArtifact,
  SteerRequestPayload,
} from "@repo/shared/wire";
import { Result } from "better-result";

import { createAgentClient, type AgentClient, type AgentError } from "./client.ts";
import {
  originHash,
  targetForBinding,
  type ExecutionTarget,
  type ExecutionTargets,
} from "./execution-targets.ts";
import { createRoutedCancellation } from "./routed-cancellation.ts";

export interface ExecutionAddress {
  readonly continuationKey: string;
  readonly dispatchId?: string;
}

export type ConversationAgentClient = Pick<
  AgentClient,
  "sendMessage" | "sendInteraction" | "sendReset" | "sendCancel"
> & {
  prepareContinuation(address: ExecutionAddress): Promise<Result<void, AgentError>>;
  supportsCancel(address: ExecutionAddress): Promise<boolean>;
  streamAccess(
    address: ExecutionAddress,
  ): Promise<Result<{ client: AgentClient; runtime: string }, AgentError>>;
  sendSteer(
    payload: SteerRequestPayload,
    dispatchId?: string,
  ): ReturnType<AgentClient["sendSteer"]>;
  fetchArtifact(
    artifact: RenderArtifact,
    dispatchId: string,
    continuationKey: string,
  ): ReturnType<AgentClient["fetchArtifact"]>;
};

type RoutingStore = Pick<ConversationStore, "executions" | "execution" | "deliveries">;
interface Registry {
  readonly config: ExecutionTargets;
  readonly secret: string;
  readonly store: RoutingStore;
}
interface SingleDeployment {
  readonly baseUrl: string;
  readonly secret: string;
  readonly store: RoutingStore;
}

function unavailable(cause: unknown) {
  return new UpstreamError({ service: "agent routing", status: 503, detail: messageOf(cause) });
}

/** A Redis timeout cannot prove the absence of an existing session. */
async function guarded<T>(
  work: () => Promise<Result<T, AgentError>>,
): Promise<Result<T, AgentError>> {
  return Result.flatten(await Result.tryPromise({ try: work, catch: unavailable }));
}

/** Resolve a continuation without creating or resuming a turn on either server. */
async function probe(deps: Registry, id: string, key: string) {
  const target = deps.config.targets.find((item) => item.identity.id === id && item.enabled);
  if (!target) return Result.err(unavailable("execution target unavailable"));
  const reply = await createAgentClient({
    baseUrl: target.origin,
    protectionBypass: target.protectionBypass,
    secret: deps.secret,
    continuationKey: key,
  }).probe();
  if (Result.isError(reply)) return Result.err(reply.error);
  const actual = reply.value.identity;
  if (
    actual.id !== id ||
    actual.projectId !== target.identity.projectId ||
    actual.runtime !== target.identity.runtime ||
    actual.sandbox !== target.identity.sandbox
  )
    return Result.err(unavailable("execution deployment identity mismatch"));
  return Result.ok({ target, sessionId: reply.value.sessionId });
}

async function establish(
  deps: Registry,
  key: string,
): Promise<Result<ExecutionBinding, AgentError>> {
  const { config, store } = deps;
  const previous = await probe(deps, config.legacy, key);
  if (Result.isError(previous)) return previous;
  const held = await store.deliveries.readStrict(key);
  if (Result.isError(held)) return Result.err(unavailable(held.error));
  const { sessionId } = previous.value;
  if (held.value?.sessionId && held.value.sessionId !== sessionId)
    return Result.err(unavailable("legacy delivery and session ownership disagree"));

  // An unclaimed message predates affinity, even if Eve has no session yet.
  const unused = !sessionId && !held.value && (await store.deliveries.queueDepth(key, true)) === 0;
  let target = previous.value.target;
  if (unused && config.current !== config.legacy) {
    const candidate = await probe(deps, config.current, key);
    if (Result.isError(candidate)) return candidate;
    if (candidate.value.sessionId)
      return Result.err(unavailable("candidate already owns an unregistered session"));
    target = candidate.value.target;
  }
  const binding: ExecutionBinding = {
    version: 1,
    generation: crypto.randomUUID(),
    identity: target.identity,
    originHash: originHash(target.origin),
    sessionId,
  };
  // Redis returns the winning owner's snapshot if a concurrent gateway got here first.
  const stored = await store.execution.bind(key, binding, target.identity.id !== config.legacy);
  if (Result.isError(stored)) return Result.err(unavailable(stored.error));
  return stored.value
    ? Result.ok(stored.value)
    : Result.err(unavailable("could not retain conversation ownership"));
}

function verifiedClient(deps: Registry, key: string, binding: ExecutionBinding) {
  const selected = targetForBinding(deps.config, binding);
  if (Result.isError(selected)) return Result.err(unavailable(selected.error));
  return Result.ok({
    target: selected.value,
    binding,
    client: createAgentClient({
      baseUrl: selected.value.origin,
      protectionBypass: selected.value.protectionBypass,
      secret: deps.secret,
      continuationKey: key,
      generation: binding.generation,
    }),
  });
}

interface Owner {
  readonly target: ExecutionTarget;
  readonly binding: ExecutionBinding;
  readonly client: AgentClient;
}

/** Cancellation can only read existing records. A missing pin cannot authorize a new execution. */
async function resolveOwner(
  deps: Registry,
  address: ExecutionAddress,
  readOnly = false,
): Promise<Result<Owner, AgentError>> {
  const { continuationKey: key, dispatchId } = address;
  const record = await deps.store.executions.read(key);
  if (Result.isError(record)) return Result.err(unavailable(record.error));
  let binding = record.value;
  if (!binding) {
    if (readOnly) return Result.err(unavailable("missing conversation owner"));
    const created = await establish(deps, key);
    if (Result.isError(created)) return created;
    binding = created.value;
  }
  const owner = verifiedClient(deps, key, binding);
  if (Result.isError(owner) || !dispatchId) return owner;
  return pinOwner(deps.store, key, dispatchId, owner.value, readOnly);
}

/** Never assign a historical dispatch to a new generation when a reset wins the race. */
async function pinOwner(
  store: RoutingStore,
  key: string,
  dispatchId: string,
  owner: Owner,
  readOnly: boolean,
): Promise<Result<Owner, AgentError>> {
  const { binding } = owner;
  const pinned = readOnly
    ? await store.executions.dispatch(dispatchId)
    : await store.execution.pinDispatch(key, dispatchId, binding.generation);
  if (Result.isError(pinned)) return Result.err(unavailable(pinned.error));
  if (!pinned.value || !sameExecutionBinding(pinned.value, binding))
    return Result.err(unavailable("dispatch no longer matches its conversation generation"));
  return Result.ok(owner);
}

/** Restoring a single URL must never redirect existing conversations or historical downloads. */
async function directClient(deps: SingleDeployment, address: ExecutionAddress) {
  const { continuationKey, dispatchId } = address;
  const record = await deps.store.executions.read(continuationKey);
  if (Result.isError(record)) return Result.err(unavailable(record.error));
  if (record.value) return Result.err(unavailable("restore the conversation deployment registry"));
  if (dispatchId) {
    const snapshot = await deps.store.executions.dispatch(dispatchId);
    if (Result.isError(snapshot)) return Result.err(unavailable(snapshot.error));
    if (snapshot.value) return Result.err(unavailable("restore the dispatch deployment registry"));
  }
  return Result.ok({
    client: createAgentClient({ baseUrl: deps.baseUrl, secret: deps.secret, continuationKey }),
    binding: undefined,
  });
}

interface Endpoint {
  client: AgentClient;
  binding: ExecutionBinding | undefined;
}

async function artifactClient(
  deps: Registry | SingleDeployment,
  continuationKey: string,
  dispatchId: string,
): Promise<Result<Endpoint, AgentError>> {
  if ("baseUrl" in deps) return directClient(deps, { continuationKey, dispatchId });
  const snapshot = await deps.store.executions.dispatch(dispatchId);
  if (Result.isError(snapshot)) return Result.err(unavailable(snapshot.error));
  // The dispatch retains its original render owner after a reset.
  if (snapshot.value) return verifiedClient(deps, continuationKey, snapshot.value);
  // Only a matching delivery from before the upgrade can lack a dispatch pin.
  const held = await deps.store.deliveries.readStrict(continuationKey);
  if (Result.isError(held) || held.value?.dispatchId !== dispatchId || !held.value.sessionId)
    return Result.err(unavailable("missing artifact dispatch owner"));
  const legacy = await probe(deps, deps.config.legacy, continuationKey);
  if (Result.isError(legacy)) return legacy;
  if (legacy.value.sessionId !== held.value.sessionId)
    return Result.err(unavailable("legacy session does not own the artifact"));
  const owner = await resolveOwner(deps, { continuationKey });
  if (Result.isError(owner)) return owner;
  if (
    owner.value.target.identity.id !== deps.config.legacy ||
    owner.value.binding.sessionId !== held.value.sessionId
  )
    return Result.err(unavailable("legacy artifact owner changed"));
  return pinOwner(deps.store, continuationKey, dispatchId, owner.value, false);
}

/** One transport surface for fresh and retained sessions. */
export function createRoutedAgentClient(
  deps: Registry | SingleDeployment,
): ConversationAgentClient {
  async function route(address: ExecutionAddress): Promise<Result<Endpoint, AgentError>> {
    return "config" in deps ? resolveOwner(deps, address) : directClient(deps, address);
  }

  async function dispatch(
    payload: DeliveryPayload | InteractionPayload,
    deliver: (client: AgentClient) => ReturnType<AgentClient["sendMessage"]>,
  ) {
    const selected = await route(payload);
    if (Result.isError(selected)) return Result.err(selected.error);
    const { client, binding } = selected.value;
    const sent = await deliver(client);
    if (Result.isError(sent) || !binding) return sent;
    if (sent.value.continuationToken !== payload.continuationKey)
      return Result.err(unavailable("session acknowledgement has a different continuation"));
    const confirmed = await deps.store.execution.confirmSession(
      payload.continuationKey,
      payload.dispatchId,
      binding.generation,
      sent.value.sessionId,
    );
    if (!confirmed) return Result.err(unavailable("session acknowledgement lost its binding"));
    return sent;
  }

  const cancellation =
    "config" in deps
      ? createRoutedCancellation({
          resolve: (address) => guarded(() => resolveOwner(deps, address, true)),
        })
      : undefined;

  return {
    supportsCancel: async (address) =>
      cancellation ? cancellation.supportsCancel(address) : false,
    sendCancel: async (payload) =>
      cancellation
        ? cancellation.sendCancel(payload)
        : Result.ok({ ok: true, status: "unsupported" }),
    prepareContinuation: (address) =>
      guarded(async () => {
        const selected = await route(address);
        return Result.isError(selected) ? Result.err(selected.error) : Result.ok(undefined);
      }),
    sendMessage: (payload) =>
      guarded(() => dispatch(payload, (client) => client.sendMessage(payload))),
    sendInteraction: (payload) =>
      guarded(() => dispatch(payload, (client) => client.sendInteraction(payload))),
    sendSteer: (payload, dispatchId) =>
      guarded(async () => {
        const selected = await route(dispatchId ? { ...payload, dispatchId } : payload);
        return Result.isError(selected)
          ? Result.err(selected.error)
          : selected.value.client.sendSteer(payload);
      }),
    sendReset: (payload) =>
      guarded(async () => {
        const selected = await route(payload);
        if (Result.isError(selected)) return Result.err(selected.error);
        const { client, binding } = selected.value;
        const reset = await client.sendReset(payload);
        if (Result.isError(reset) || !binding) return reset;
        const retired = await deps.store.execution.retireSession(
          payload.continuationKey,
          payload.resetId,
          binding.generation,
        );
        return retired ? reset : Result.err(unavailable("reset lost its generation fence"));
      }),
    fetchArtifact: (artifact, dispatchId, continuationKey) =>
      guarded(async () => {
        const selected = await artifactClient(deps, continuationKey, dispatchId);
        return Result.isError(selected)
          ? Result.err(selected.error)
          : selected.value.client.fetchArtifact(artifact, dispatchId);
      }),
    streamAccess: (address) =>
      guarded(async () => {
        const selected = await route(address);
        if (Result.isError(selected)) return Result.err(selected.error);
        const { client, binding } = selected.value;
        return Result.ok({ client, runtime: binding?.identity.runtime ?? "eve-1.29.0" });
      }),
  };
}
