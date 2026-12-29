import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { styleDetails } from "../../responses.ts";

export const get_style = defineTool({
  description: "Get full details of a published style by its key.",
  access: { risk: "read" },
  input: z.strictObject({
    style_key: z.string().describe("The style key"),
  }),
  execute: async ({ style_key }) => {
    const result = await figma.request("GET", `/v1/styles/${style_key}`, styleDetails);
    return result.map((data) => data.meta);
  },
});
