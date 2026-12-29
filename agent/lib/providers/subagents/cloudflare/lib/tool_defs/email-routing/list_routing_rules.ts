import { z } from "zod";

import { UpstreamError } from "../../../../../../../../shared/core/errors.ts";
import { Result } from "../../../../../../../../shared/core/result/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { cloudflare } from "../../client.ts";
import { zoneId } from "../../constants.ts";

/** The SDK marks the matchers and actions optional, but a routing report needs both. */
const rulesSchema = z.array(
  z.looseObject({
    id: z.string(),
    matchers: z.array(
      z.looseObject({
        type: z.string(),
        field: z.string().optional(),
        value: z.string().optional(),
      }),
    ),
    actions: z.array(z.looseObject({ type: z.string(), value: z.array(z.string()).optional() })),
    priority: z.number().optional(),
    name: z.string().optional(),
    enabled: z.boolean().optional(),
  }),
);

export const list_routing_rules = defineTool({
  description:
    "List every Email Routing rule for a zone — which addresses forward where, in priority order. Start here when asked what happens to mail for a given address.",
  access: { risk: "read" },
  input: z.strictObject({ zone_id: zoneId }),
  execute: async ({ zone_id }) => {
    const rules = await Array.fromAsync(cloudflare().emailRouting.rules.list({ zone_id }));
    const parsed = rulesSchema.safeParse(rules);
    if (!parsed.success) {
      return Result.err(
        new UpstreamError({
          service: "Cloudflare",
          status: 502,
          detail: `unexpected rules response: ${z.prettifyError(parsed.error)}`,
        }),
      );
    }
    return Result.ok(
      JSON.stringify(parsed.data.toSorted((a, b) => (a.priority ?? 0) - (b.priority ?? 0))),
    );
  },
});
