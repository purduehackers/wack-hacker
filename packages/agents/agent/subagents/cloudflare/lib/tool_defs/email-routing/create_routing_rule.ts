import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { cloudflare } from "../../client.ts";
import { routingRuleInput } from "../../constants.ts";
import { routingRuleParams } from "../../routing-rule.ts";

export const create_routing_rule = defineTool({
  description:
    "Forward one address to one verified destination. Use create_destination_address first if the address is missing.",
  access: { risk: "write" },
  input: routingRuleInput,
  execute: async (rule) =>
    JSON.stringify(await cloudflare().emailRouting.rules.create(routingRuleParams(rule))),
});
