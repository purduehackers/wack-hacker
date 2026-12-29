import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { fileKey } from "../../constants.ts";
import { fileComponents } from "../../responses.ts";

export const list_file_components = defineTool({
  description: "List components in a specific Figma file.",
  access: { risk: "read" },
  input: z.strictObject({
    file_key: fileKey,
  }),
  execute: async ({ file_key }) => {
    const result = await figma.request("GET", `/v1/files/${file_key}/components`, fileComponents);
    return result.map((data) => data.meta);
  },
});
