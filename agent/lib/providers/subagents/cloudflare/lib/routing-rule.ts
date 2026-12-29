import type { RuleCreateParams } from "cloudflare/resources/email-routing/rules/rules";
import type { z } from "zod";

import type { routingRuleInput } from "./constants.ts";

/** Cloudflare uses the same single matcher and action for both create and replace. */
export function routingRuleParams({
  match_address,
  forward_to,
  ...options
}: z.output<typeof routingRuleInput>): RuleCreateParams {
  return {
    ...options,
    matchers: [{ type: "literal", field: "to", value: match_address }],
    actions: [{ type: "forward", value: forward_to }],
  };
}
