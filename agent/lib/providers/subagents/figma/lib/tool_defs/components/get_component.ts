import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { componentDetails } from "../../responses.ts";

export const get_component = defineTool({
  description: "Get full details of a published component by its key.",
  access: { risk: "read" },
  input: z.strictObject({
    component_key: z.string().describe("The component key"),
  }),
  execute: async ({ component_key }) => {
    const result = await figma.request("GET", `/v1/components/${component_key}`, componentDetails);
    return result.map((data) => data.meta);
  },
});
