import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { fileKey } from "../../constants.ts";
import { fileStyles } from "../../responses.ts";

export const list_file_styles = defineTool({
  description: "List styles in a specific Figma file.",
  access: { risk: "read" },
  input: z.strictObject({
    file_key: fileKey,
  }),
  execute: async ({ file_key }) => {
    const result = await figma.request("GET", `/v1/files/${file_key}/styles`, fileStyles);
    return result.map((data) => data.meta);
  },
});
