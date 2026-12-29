import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { vercel } from "../../client.ts";
import { TEAM } from "../../constants.ts";

export const create_global_config_token = defineTool({
  description:
    "Create a Global Config read token. Return only its id and label. Use the Vercel dashboard to create a token if you need its secret.",
  access: { risk: "write" },
  input: z.strictObject({
    global_config_id: z.string(),
    label: z.string(),
  }),
  execute: async ({ global_config_id, label }) => {
    const result = await vercel().globalConfig.createEdgeConfigToken({
      ...TEAM,
      edgeConfigId: global_config_id,
      requestBody: { label },
    });
    return JSON.stringify({ id: result.id, label });
  },
});
