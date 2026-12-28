import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { projectFiles, summarizeFile } from "../../responses.ts";

export const list_project_files = defineTool({
  description:
    "List files in a specific project. Returns file keys, names, last modified times, and thumbnail URLs.",
  access: { risk: "read" },
  input: z.strictObject({
    project_id: z.string().describe("The project ID"),
  }),
  execute: async ({ project_id }) => {
    const result = await figma.request("GET", `/v1/projects/${project_id}/files`, projectFiles);
    return result.map((data) => data.files.map((file) => summarizeFile(file)));
  },
});
