import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { vercel } from "../../client.ts";
import { TEAM } from "../../constants.ts";
import { serializeTokenMetadata } from "../../redaction.ts";

export const list_global_config_tokens = defineTool({
  description: "List Global Config read token metadata. Omit token values.",
  access: { risk: "read" },
  input: z.strictObject({ global_config_id: z.string() }),
  execute: async ({ global_config_id }) => {
    const result = await vercel().globalConfig.getEdgeConfigTokens({
      ...TEAM,
      edgeConfigId: global_config_id,
    });
    return serializeTokenMetadata(result);
  },
});
