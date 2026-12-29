import { Result } from "better-result";
import { z } from "zod";

import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { octokit, requestIfPresent } from "../../client.ts";
import { branchName, env, repoField } from "../../constants.ts";

export const get_branch_protection = defineTool({
  description: `Get branch protection rules — required status checks, review requirements, admin enforcement, and push restrictions. Returns 'not protected' if no rules are set.`,
  access: { risk: "read" },
  input: z.strictObject({
    repo: repoField,
    branch: branchName,
  }),
  execute: async ({ repo, branch }) => {
    const response = await requestIfPresent("read GitHub branch protection", () =>
      octokit().rest.repos.getBranchProtection({ owner: env.GITHUB_ORG, repo, branch }),
    );
    if (Result.isError(response)) return response;
    if (response.value === undefined) {
      return JSON.stringify({
        protected: false,
        message: "No protection rules set",
      });
    }
    const { data } = response.value;
    return JSON.stringify({
      required_status_checks: data.required_status_checks,
      enforce_admins: data.enforce_admins?.enabled,
      required_pull_request_reviews: data.required_pull_request_reviews
        ? {
            required_approving_review_count:
              data.required_pull_request_reviews.required_approving_review_count,
            dismiss_stale_reviews: data.required_pull_request_reviews.dismiss_stale_reviews,
            require_code_owner_reviews:
              data.required_pull_request_reviews.require_code_owner_reviews,
          }
        : wireNull,
      restrictions: data.restrictions,
    });
  },
});
