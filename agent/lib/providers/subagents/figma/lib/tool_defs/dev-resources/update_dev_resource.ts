import type { PutDevResourcesRequestBody } from "@figma/rest-api-spec";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { devResource } from "../../responses.ts";

export const update_dev_resource = defineTool({
  description: "Update an existing dev resource's URL or name.",
  access: { risk: "write" },
  input: z.strictObject({
    dev_resource_id: z.string().describe("The dev resource ID to update"),
    url: z.url().exactOptional().describe("New URL"),
    name: z.string().trim().min(1).exactOptional().describe("New display name"),
  }),
  execute: ({ dev_resource_id, ...changes }) => {
    const entry: PutDevResourcesRequestBody["dev_resources"][number] = {
      id: dev_resource_id,
      ...changes,
    };
    return figma.request(
      "PUT",
      "/v1/dev_resources",
      z.looseObject({
        links_updated: z.array(devResource).optional(),
        errors: z.array(z.object({ id: z.string().optional(), error: z.string() })).optional(),
      }),
      { dev_resources: [entry] },
    );
  },
});
