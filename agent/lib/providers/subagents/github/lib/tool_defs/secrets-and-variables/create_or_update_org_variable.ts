import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { octokit, requestIfPresent } from "../../client.ts";
import { env, selectedRepositoryIds, variableName, visibilityField } from "../../constants.ts";

export const create_or_update_org_variable = defineTool({
  description: `Create or update an Actions variable for the organization. Updates if it exists, creates if it doesn't. Set visibility to control repo access.`,
  access: { risk: "destructive" },
  input: z.strictObject({
    name: variableName,
    value: z.string().describe("Variable value"),
    visibility: visibilityField,
    selected_repository_ids: selectedRepositoryIds,
  }),
  execute: async (input) => {
    const variable = { org: env.GITHUB_ORG, ...input };
    const actions = octokit().rest.actions;
    const updated = await requestIfPresent("update GitHub organization variable", () =>
      actions.updateOrgVariable(variable),
    );
    if (Result.isError(updated)) return updated;
    if (updated.value === undefined) await actions.createOrgVariable(variable);
    return JSON.stringify({ created_or_updated: true, name: input.name });
  },
});
