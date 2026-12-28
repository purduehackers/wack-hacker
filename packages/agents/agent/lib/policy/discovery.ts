import { Result } from "@repo/shared/result";
import type { SessionAuthContext } from "eve/context";

import { decideCapability } from "./engine.ts";
import { requirePrincipal } from "./principal.ts";
import type { CapabilityDescriptor } from "./types.ts";

/** Hide the specialist when either authentication or the policy check fails. */
export function subagentDiscoverable(
  current: SessionAuthContext | null | undefined,
  descriptor: CapabilityDescriptor,
): boolean {
  // Explicit archive lookups use Alexandria alone, including when the root can call Discord directly.
  if (descriptor.name === "discord" && current?.attributes.alexandriaRequested === "1")
    return false;
  const principal = requirePrincipal(current);
  if (Result.isError(principal)) return false;
  const decision = decideCapability(principal.value, descriptor);
  return !Result.isError(decision) && decision.value.discover;
}
