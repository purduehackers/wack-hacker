import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { fileKey } from "../../constants.ts";
import { variablesResponse } from "../../responses.ts";

export const get_local_variables = defineTool({
  description:
    "Get all local variables and variable collections in a Figma file, including unpublished ones. Variables have modes (e.g., Light/Dark) with per-mode values.",
  access: { risk: "read" },
  input: z.strictObject({
    file_key: fileKey,
  }),
  execute: async ({ file_key }) => {
    const result = await figma.request(
      "GET",
      `/v1/files/${file_key}/variables/local`,
      variablesResponse,
    );
    return result.map((data) => data.meta);
  },
});
