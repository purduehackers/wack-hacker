import { z } from "zod";

import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { octokit } from "../../client.ts";
import { branchName, env, repoField } from "../../constants.ts";

export const set_branch_protection = defineTool({
  description: `Replace branch protection rules for status checks, admin enforcement, reviews, and push restrictions. Omitted rules and explicit nulls clear existing settings. Read the current rules first and include every setting to keep.`,
  access: { risk: "destructive" },
  input: z.strictObject({
    repo: repoField,
    branch: branchName,
    required_status_checks: z
      .strictObject({
        strict: z.boolean(),
        contexts: z.array(z.string()),
      })
      .nullable()
      .optional(),
    enforce_admins: z.boolean().nullable().optional(),
    required_pull_request_reviews: z
      .strictObject({
        required_approving_review_count: z.int().min(0).max(6).exactOptional(),
        dismiss_stale_reviews: z.boolean().exactOptional(),
        require_code_owner_reviews: z.boolean().exactOptional(),
      })
      .nullable()
      .optional(),
    restrictions: z
      .strictObject({
        users: z.array(z.string()),
        teams: z.array(z.string()),
      })
      .nullable()
      .optional(),
  }),
  execute: async ({ repo, branch, ...rules }) => {
    await octokit().rest.repos.updateBranchProtection({
      owner: env.GITHUB_ORG,
      repo,
      branch,
      required_status_checks: rules.required_status_checks ?? wireNull,
      enforce_admins: rules.enforce_admins ?? wireNull,
      required_pull_request_reviews: rules.required_pull_request_reviews ?? wireNull,
      restrictions: rules.restrictions ?? wireNull,
    });
    return JSON.stringify({ updated: true, repo, branch });
  },
});
