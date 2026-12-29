import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { octokit, requestIfPresent } from "../../client.ts";
import { env, repoField, variableName } from "../../constants.ts";

export const create_or_update_repo_variable = defineTool({
  description: `Create or update an Actions variable for a repository. Updates if it exists, creates if it doesn't.`,
  access: { risk: "destructive" },
  input: z.strictObject({
    repo: repoField,
    name: variableName,
    value: z.string().describe("Variable value"),
  }),
  execute: async ({ repo, name, value }) => {
    const variable = { owner: env.GITHUB_ORG, repo, name, value };
    const actions = octokit().rest.actions;
    const updated = await requestIfPresent("update GitHub repository variable", () =>
      actions.updateRepoVariable(variable),
    );
    if (Result.isError(updated)) return updated;
    if (updated.value === undefined) await actions.createRepoVariable(variable);
    return JSON.stringify({ created_or_updated: true, name });
  },
});
