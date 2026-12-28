import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { serviceAccountFields } from "../../constants.ts";
import { documentId } from "../../documents.ts";
import { projectServiceAccount } from "../../projections.ts";

export const update_service_account = defineTool({
  description:
    "Update a service account. Set `revoked: true` to kill its API key without deleting the record (preserves audit trail).",
  access: { risk: "destructive" },
  input: z.strictObject({
    id: documentId,
    ...z.object(serviceAccountFields).partial().shape,
  }),
  execute: async ({ id, ...rest }) => {
    const data = {
      ...(rest.name !== undefined && { name: rest.name }),
      ...(rest.roles !== undefined && { roles: rest.roles }),
      ...(rest.revoked !== undefined && { revoked: rest.revoked }),
    };
    const result = await payload.update({
      collection: "service-accounts",
      id,
      data,
    });
    return result.map((doc) => JSON.stringify(projectServiceAccount(doc)));
  },
});
