import { Engine, PolicyError, module } from "@rayhanadev/verdex";
import { roleAtLeast, UserRole } from "@repo/shared/discord";
import { InvariantViolated } from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import { z } from "zod";

import {
  CapabilityKind,
  Confirmation,
  PolicySource,
  RiskLevel,
  type CapabilityDecision,
  type CapabilityDescriptor,
  type PolicyEvaluationContext,
  type PolicyPrincipal,
} from "./types.ts";

const roleSchema = z.enum(UserRole);
const inputSchema = z.strictObject({
  principal: z.strictObject({
    userId: z.string().min(1),
    role: roleSchema,
    source: z.enum(PolicySource),
  }),
  budget: z
    .strictObject({ used: z.number().nonnegative(), limit: z.number().positive() })
    .optional(),
  capability: z.strictObject({
    kind: z.enum(CapabilityKind),
    name: z.string().min(1),
    minRole: roleSchema,
    risk: z.enum(RiskLevel),
    confirmation: z.enum(Confirmation).optional(),
  }),
});

type PolicyInput = z.output<typeof inputSchema>;
function authorized(input: PolicyInput): boolean {
  return roleAtLeast(input.principal.role, input.capability.minRole);
}

function confirmationFor(capability: PolicyInput["capability"]): Confirmation {
  if (capability.confirmation !== undefined) return capability.confirmation;
  if (capability.risk === RiskLevel.Read) return Confirmation.None;
  if (capability.risk === RiskLevel.Write) return Confirmation.None;
  return Confirmation.Self;
}

function withinBudget(input: PolicyInput): boolean {
  return (
    input.principal.role !== UserRole.Public ||
    input.budget === undefined ||
    input.budget.used < input.budget.limit
  );
}

function confirmationAvailable(input: PolicyInput): boolean {
  return (
    input.principal.source !== PolicySource.Scheduled ||
    confirmationFor(input.capability) === Confirmation.None
  );
}

/** Every policy dimension has an explicit deny fallback. */
const capabilities = module("capabilities", { input: inputSchema })
  .default("discover", false)
  .when("discover", (ctx) => authorized(ctx.input), true)
  .default("execute", false)
  .when(
    "execute",
    (ctx) => authorized(ctx.input) && withinBudget(ctx.input) && confirmationAvailable(ctx.input),
    true,
  )
  .default("approve", "deny" as const)
  .complete("approve", (ctx) => {
    if (!authorized(ctx.input) || !withinBudget(ctx.input) || !confirmationAvailable(ctx.input)) {
      return "deny" as const;
    }
    return confirmationFor(ctx.input.capability);
  });

const engine = new Engine().add(capabilities);

/** Stable policy entry point. Engine/schema failures become typed, fail-closed results. */
export function decideCapability(
  principal: PolicyPrincipal,
  capability: CapabilityDescriptor,
  context: PolicyEvaluationContext = {},
): Result<CapabilityDecision, InvariantViolated> {
  return Result.try({
    try: () => {
      const input = { principal, capability, budget: context.budget } satisfies PolicyInput;
      const discover = engine.capabilities.discover({ input });
      const execute = engine.capabilities.execute({ input });
      const approve = engine.capabilities.approve({ input });
      const decision = {
        discover: discover.defined && discover.result,
        execute: execute.defined && execute.result,
        approve: approve.defined ? approve.result : "deny",
      } satisfies CapabilityDecision;
      if (!decision.discover) return { ...decision, denial: "role" as const };
      if (decision.execute) return decision;
      const denial = withinBudget(input) ? ("confirmation" as const) : ("budget" as const);
      return { ...decision, denial };
    },
    catch: (cause) =>
      new InvariantViolated({
        invariant: "Verdex capability policy evaluates synchronously",
        detail: cause instanceof PolicyError ? cause.message : String(cause),
      }),
  });
}
