import { z } from "zod";

import type { DomainToolSpec } from "./domain-tools.ts";

/** These fields belong to the Eve proposal only. They never reach a provider. */
export const approvalFields = {
  approval_action: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .describe(
      "Write the action after 'Allow Wack Hacker to '. Start with the tool's action verb in lowercase. Name exactly what this call changes, including target and audience. Bold only **important names**, **counts** or **times**. Use human names from context, never IDs, mentions, secrets, URLs or a question mark.",
    ),
  approval_subtext: z
    .string()
    .trim()
    .min(1)
    .max(220)
    .describe(
      "One optional sentence about scope, consequences or a material caveat supported by this call, the tool description or prior results. Bold only **important values**. No speculation, promises, raw arguments or private data. Omit if redundant.",
    )
    .optional(),
};

export function proposalSchema(spec: DomainToolSpec): z.ZodType {
  const gated =
    spec.access.confirm === undefined
      ? spec.access.risk === "destructive"
      : spec.access.confirm !== "none";
  return gated && spec.input instanceof z.ZodObject
    ? spec.input.safeExtend(approvalFields)
    : spec.input;
}

const proposal = z.looseObject({
  approval_action: z.unknown().optional(),
  approval_subtext: z.unknown().optional(),
});

export function providerInput(input: unknown): unknown {
  const parsed = proposal.safeParse(input);
  if (!parsed.success) return input;
  const { approval_action: _action, approval_subtext: _subtext, ...parameters } = parsed.data;
  return parameters;
}
