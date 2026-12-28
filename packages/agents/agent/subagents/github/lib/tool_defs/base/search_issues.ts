import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { octokit } from "../../client.ts";
import { env, paginationInputShape } from "../../constants.ts";

/** GitHub can return each label as a bare name or a label object. */
const issueLabelNameSchema = z.union([
  z.string(),
  z.looseObject({ name: z.string().optional() }).transform((label) => label.name),
]);

export const search_issues = defineTool({
  description:
    "Search issues and pull requests across purduehackers repos. Supports GitHub search qualifiers like 'is:open', 'is:pr', 'label:bug', 'is:merged'. Returns number, title, state, URL, labels, and dates.",
  access: { risk: "read" },
  input: z.strictObject({
    query: z
      .string()
      .describe("Search query with GitHub qualifiers (e.g. 'bug is:open', 'is:pr is:merged')"),
    sort: z.enum(["created", "updated", "comments"]).exactOptional(),
    order: z.enum(["asc", "desc"]).exactOptional(),
    ...paginationInputShape,
  }),
  execute: async ({ query, per_page, page, ...sorting }) => {
    const { data } = await octokit().rest.search.issuesAndPullRequests({
      q: `${query} org:${env.GITHUB_ORG}`,
      ...sorting,
      per_page: per_page ?? 20,
      page: page ?? 1,
    });
    return JSON.stringify({
      total_count: data.total_count,
      items: data.items.map((i) => ({
        number: i.number,
        title: i.title,
        state: i.state,
        html_url: i.html_url,
        user: i.user?.login,
        labels: i.labels.map((label) => issueLabelNameSchema.safeParse(label).data),
        created_at: i.created_at,
        updated_at: i.updated_at,
        is_pull_request: !!i.pull_request,
      })),
    });
  },
});
