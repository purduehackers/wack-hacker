import { json, z } from "zod";

import { Confirmation, RiskLevel } from "./types.ts";

/** These fields belong to the Eve proposal only. They never reach a provider. */
export const approvalFields = {
  approval_action: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .describe(
      "Write the action after 'Allow Wack Hacker to '. Start with the operation verb in lowercase, omitting any provider prefix. Name exactly what this call changes, including target and audience. Bold only **important names**, **counts** or **times**. Use human names from the actual target, never IDs, mentions, secrets, URLs or a question mark.",
    ),
  approval_subtext: z
    .string()
    .trim()
    .min(1)
    .max(220)
    .describe(
      "Write one short sentence about scope, consequences or a material caveat supported by this call, the tool description or prior results. Bold only **important values**. No speculation, promises, raw arguments or private data. Omit if redundant.",
    )
    .optional(),
};

// Root and specialist discovery must return the same schema object for a given operation.
const proposals = new WeakMap<z.ZodType, z.ZodType>();

/** Offer model-authored display fields only on tools that can ask for approval. */
export function proposalSchema(spec: {
  readonly input: z.ZodType;
  readonly access: { readonly risk: RiskLevel; readonly confirm?: Confirmation | undefined };
}): z.ZodType {
  const gated =
    spec.access.confirm === undefined
      ? spec.access.risk === RiskLevel.Destructive
      : spec.access.confirm !== Confirmation.None;
  if (!gated || !(spec.input instanceof z.ZodObject)) return spec.input;
  const cached = proposals.get(spec.input);
  if (cached) return cached;
  const schema = spec.input.safeExtend(approvalFields);
  proposals.set(spec.input, schema);
  return schema;
}

const proposal = z.looseObject({
  approval_action: json().optional(),
  approval_subtext: json().optional(),
});

/** Strip top-level presentation fields before access to providers or audit storage. */
export function providerInput(input: unknown): unknown {
  const parsed = proposal.safeParse(input);
  if (!parsed.success) return input;
  const { approval_action: _action, approval_subtext: _subtext, ...parameters } = parsed.data;
  return parameters;
}
