import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { fileKey } from "../../constants.ts";

const versionPage = z.object({
  versions: z.array(
    z
      .object({
        id: z.string(),
        label: z.string().nullable(),
        description: z.string().nullable(),
        created_at: z.string(),
        user: z.object({ handle: z.string() }),
      })
      .transform(({ id, label, description, created_at, user }) => ({
        id,
        label,
        description,
        createdAt: created_at,
        user: user.handle,
      })),
  ),
  pagination: z.object({ prev_page: z.string().optional(), next_page: z.string().optional() }),
});
export const list_versions = defineTool({
  description:
    "List version history of a Figma file. Returns version IDs, labels, descriptions, timestamps, and the user who created each version.",
  access: { risk: "read" },
  input: z.strictObject({
    file_key: fileKey,
    page_size: z
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Number of versions to return (max 100)"),
    before: z.string().optional().describe("Version ID to paginate before"),
    after: z.string().optional().describe("Version ID to paginate after"),
  }),
  execute: ({ file_key, page_size, before, after }) => {
    const params = new URLSearchParams();
    if (page_size) params.set("page_size", String(page_size));
    if (before) params.set("before", before);
    if (after) params.set("after", after);
    const qs = params.toString();

    return figma.request("GET", `/v1/files/${file_key}/versions${qs ? `?${qs}` : ""}`, versionPage);
  },
});
