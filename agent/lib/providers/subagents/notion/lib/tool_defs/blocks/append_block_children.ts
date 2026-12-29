import type { AppendBlockChildrenParameters } from "@notionhq/client/build/src/api-endpoints";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { toolJsonObject } from "../../../../../lib/schema.ts";
import { notion } from "../../client.ts";
import { invalidNotionInput, isBlockChildren } from "../../notion-input.ts";

export const append_block_children = defineTool({
  description:
    "Append blocks to a page or container block. children is an array of block objects in Notion API format (e.g. [{ paragraph: { rich_text: [{ text: { content: 'Hello' } }] } }]).",
  access: { risk: "write" },
  input: z.strictObject({
    block_id: z.string().describe("Parent block or page UUID"),
    children: z.array(toolJsonObject).min(1).describe("Array of block objects to append"),
    after: z
      .string()
      .optional()
      .describe("Block UUID after which to insert the new blocks (default: end)"),
  }),
  execute: async ({ block_id, children, after }) => {
    if (!isBlockChildren(children)) {
      return invalidNotionInput("Specify a single content kind for each child block");
    }
    const params: AppendBlockChildrenParameters = { block_id, children };
    if (after !== undefined) params.position = { type: "after_block", after_block: { id: after } };
    const result = await notion.blocks.children.append(params);
    return {
      appended: result.results.length,
      blocks: result.results.map((b) => ({
        id: b.id,
        type: "type" in b ? b.type : undefined,
      })),
    };
  },
});
