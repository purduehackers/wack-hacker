import { json, z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { toolJsonObject } from "../../../../../lib/schema.ts";
import { vercel } from "../../client.ts";
import { TEAM } from "../../constants.ts";

// Muse needs a finite input schema. Validate nested array elements after the outer array.
const itemsArray = z.fromJSONSchema({ type: "array", items: {} }).pipe(z.array(json()));
const configValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  toolJsonObject,
  itemsArray,
]);

export const patch_global_config_items = defineTool({
  description:
    "Upsert or delete items in a Global Config. Pass an array of operations: { operation: 'create'|'update'|'upsert'|'delete', key, value? }.",
  access: { risk: "destructive" },
  input: z.strictObject({
    global_config_id: z.string(),
    items: z
      .array(
        z.discriminatedUnion("operation", [
          z.strictObject({
            operation: z.enum(["create", "update", "upsert"]),
            key: z.string().min(1),
            value: configValue,
          }),
          z.strictObject({ operation: z.literal("delete"), key: z.string().min(1) }),
        ]),
      )
      .min(1),
  }),
  execute: async ({ global_config_id, items }) => {
    const result = await vercel().globalConfig.patchEdgeConfigItems({
      ...TEAM,
      edgeConfigId: global_config_id,
      requestBody: { items },
    });
    return JSON.stringify(result);
  },
});
