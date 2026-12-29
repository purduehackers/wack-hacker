import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { cloudflare } from "../../client.ts";
import { routingRuleInput, ruleId } from "../../constants.ts";
import { routingRuleParams } from "../../routing-rule.ts";

export const update_routing_rule = defineTool({
  description:
    "Replace an Email Routing rule's match and verified destination. Pass the full intended state.",
  access: { risk: "write" },
  input: routingRuleInput.extend({ rule_id: ruleId }),
  execute: async ({ rule_id, ...rule }) =>
    JSON.stringify(await cloudflare().emailRouting.rules.update(rule_id, routingRuleParams(rule))),
});
