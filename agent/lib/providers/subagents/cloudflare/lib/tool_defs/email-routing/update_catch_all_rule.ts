import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { cloudflare } from "../../client.ts";
import { zoneId } from "../../constants.ts";

export const update_catch_all_rule = defineTool({
  description:
    "Set the catch-all behavior for a domain. Forward unmatched mail to one verified destination or silently drop it.",
  access: { risk: "destructive", confirm: "second-party" },
  input: z
    .strictObject({
      zone_id: zoneId,
      action: z.literal(["forward", "drop"]),
      forward_to: z.array(z.email()).describe("One verified address for forward, ignored for drop"),
      enabled: z.boolean().default(true),
      name: z.string().exactOptional(),
    })
    .refine(({ action, forward_to }) => action === "drop" || forward_to.length === 1, {
      path: ["forward_to"],
      message: "Forwarding requires one verified destination",
    }),
  execute: async ({ action, forward_to, ...options }) =>
    JSON.stringify(
      await cloudflare().emailRouting.rules.catchAlls.update({
        ...options,
        matchers: [{ type: "all" }],
        actions: action === "drop" ? [{ type: "drop" }] : [{ type: "forward", value: forward_to }],
      }),
    ),
});
