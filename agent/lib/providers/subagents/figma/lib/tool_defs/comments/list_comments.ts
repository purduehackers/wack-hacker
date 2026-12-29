import { json, z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { fileKey } from "../../constants.ts";

const comment = z
  .object({
    id: z.string(),
    message: z.string(),
    user: z.object({ handle: z.string() }),
    created_at: z.string(),
    resolved_at: z.string().nullable().optional(),
    order_id: z.string().nullable(),
    parent_id: z.string().optional(),
    client_meta: json(),
  })
  .transform((entry) => {
    const summary = {
      id: entry.id,
      message: entry.message,
      author: entry.user.handle,
      createdAt: entry.created_at,
      orderId: entry.order_id,
      clientMeta: entry.client_meta,
    };
    const resolved =
      entry.resolved_at === undefined ? summary : { ...summary, resolvedAt: entry.resolved_at };
    return entry.parent_id === undefined ? resolved : { ...resolved, parentId: entry.parent_id };
  });

export const list_comments = defineTool({
  description:
    "List comments on a Figma file. Returns comment text, author, timestamp, resolved status, and thread info.",
  access: { risk: "read" },
  input: z.strictObject({
    file_key: fileKey,
    as_md: z
      .boolean()
      .default(false)
      .describe("If true, returns comment message as markdown instead of plain text"),
  }),
  execute: async ({ file_key, as_md }) => {
    const result = await figma.request(
      "GET",
      `/v1/files/${file_key}/comments${as_md ? "?as_md=true" : ""}`,
      z.object({ comments: z.array(comment) }),
    );
    return result.map((data) => data.comments);
  },
});
