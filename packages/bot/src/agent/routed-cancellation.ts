/** Stop can use only the deployment that owns the observed dispatch. */
import type { ExecutionBinding } from "@repo/shared/conversations";
import {
  EXACT_TURN_RUNTIME,
  type CancelRequestPayload,
  type CancelResponse,
} from "@repo/shared/wire";
import { Result } from "better-result";

import type { AgentClient, AgentError } from "./client.ts";
import type { ExecutionTarget } from "./execution-targets.ts";
import type { ExecutionAddress } from "./routed-client.ts";

interface CancellationRoute {
  readonly client: Pick<AgentClient, "sendCancel">;
  readonly binding: ExecutionBinding;
  readonly target: ExecutionTarget;
}

function supports({ target, binding }: CancellationRoute): boolean {
  return (
    binding.sessionId !== undefined &&
    target.enabled &&
    binding.identity.runtime === EXACT_TURN_RUNTIME &&
    target.identity.runtime === EXACT_TURN_RUNTIME &&
    target.capabilities.includes("session-affinity-v1")
  );
}

/** Derive Stop from the verified runtime of the deployment that owns this turn. */
export function createRoutedCancellation(deps: {
  readonly resolve: (
    address: ExecutionAddress & { readonly dispatchId: string },
  ) => Promise<Result<CancellationRoute, AgentError>>;
}) {
  return {
    supportsCancel: async (
      address: ExecutionAddress & { readonly sessionId?: string },
    ): Promise<boolean> => {
      if (address.dispatchId === undefined) return false;
      const selected = await deps.resolve({ ...address, dispatchId: address.dispatchId });
      return (
        Result.isOk(selected) &&
        supports(selected.value) &&
        (address.sessionId === undefined || selected.value.binding.sessionId === address.sessionId)
      );
    },
    sendCancel: async (
      payload: CancelRequestPayload,
    ): Promise<Result<CancelResponse, AgentError>> => {
      const selected = await deps.resolve(payload);
      if (Result.isError(selected)) return selected;
      if (!supports(selected.value)) return Result.ok({ ok: true, status: "unsupported" });
      if (selected.value.binding.sessionId !== payload.sessionId)
        return Result.ok({ ok: true, status: "stale" });
      return selected.value.client.sendCancel(payload);
    },
  };
}
