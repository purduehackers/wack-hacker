/** @fileoverview Policy data crosses the tool, skill and audit boundaries without carrying credentials. */
import type { ConfirmMode as Confirmation, PolicySource, RiskLevel } from "@repo/shared/db/enums";
import type { UserRole } from "@repo/shared/discord";
import type { SessionAuthContext } from "eve/context";

import type { CapabilityKind } from "./capability-kind.ts";

export { ConfirmMode as Confirmation, PolicySource, RiskLevel } from "@repo/shared/db/enums";
export { CapabilityKind } from "./capability-kind.ts";

/** Eve attributes can contain one string or a list of strings. */
export type AuthAttribute = SessionAuthContext["attributes"][string];

/** A copyable, JSON-only descriptor for every model-visible capability. */
export interface CapabilityDescriptor {
  readonly kind: CapabilityKind;
  readonly name: string;
  readonly minRole: UserRole;
  readonly risk: RiskLevel;
  /** Only destructive actions require confirmation by default. */
  readonly confirmation?: Confirmation;
}

/** Derived for the current delivery. Never persist this as a session authorization snapshot. */
export interface PolicyPrincipal {
  readonly userId: string;
  readonly role: UserRole;
  readonly source: PolicySource;
}

export interface BudgetState {
  readonly used: number;
  readonly limit: number;
}

export interface PolicyEvaluationContext {
  /** Omit only when the budget backend is unavailable (the sole fail-open dimension). */
  readonly budget?: BudgetState;
}

export interface CapabilityDecision {
  readonly discover: boolean;
  readonly execute: boolean;
  readonly approve: "deny" | Confirmation;
  readonly denial?: "role" | "budget" | "confirmation";
}
