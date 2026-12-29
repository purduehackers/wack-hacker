import type { ToolDefinition } from "eve/tools";
import type { z } from "zod";

interface CapabilityDescriptor {
  risk: "read" | "write" | "destructive";
  minRole: "public" | "organizer" | "admin";
  confirmation: "none" | "self" | "second-party";
}

export type DomainAccessDescriptor = Pick<CapabilityDescriptor, "risk"> &
  Partial<Pick<CapabilityDescriptor, "minRole">> & {
    readonly confirm?: CapabilityDescriptor["confirmation"];
    readonly reason?: string;
  };

/** Eve adds this provider operation to its catalog after the policy check. */
export type DomainToolSpec<I extends z.ZodType = z.ZodType, O = unknown> = Pick<
  ToolDefinition<z.output<I>, O>,
  "description" | "execute"
> & {
  readonly access: DomainAccessDescriptor;
  readonly input: I;
  /** Keep credential requirements beside the operation so new tools declare their own dependencies. */
  readonly requires?: string | readonly string[];
};

/** Retains the Zod input/output relationship while authoring heterogeneous registries. */
export function defineDomainTool<I extends z.ZodType, O>(
  spec: DomainToolSpec<I, O>,
): DomainToolSpec<I, O> {
  return spec;
}

export type DomainToolRegistry = Readonly<Record<string, DomainToolSpec<z.ZodType, unknown>>>;
export type DomainToolName<R extends DomainToolRegistry> = Extract<keyof R, string>;
