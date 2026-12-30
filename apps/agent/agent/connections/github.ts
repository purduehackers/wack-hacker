import { panic } from "better-result";
import { defineDynamic } from "eve/connections";
import { z } from "zod";

import { connection } from "../lib/providers/connection.ts";
import { octokit } from "../lib/providers/github/client.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "github", {
    url: "https://api.githubcopilot.com/mcp/",
    description:
      "Purdue Hackers GitHub App. Use purduehackers for owner or organization, owner_type org, and org:purduehackers in searches.",
    headers: { "X-MCP-Toolsets": "all" },
    auth: {
      async getToken() {
        return (
          z
            .object({ token: z.string().min(1) })
            .safeParse(await octokit().auth({ type: "installation" })).data ??
          panic("GitHub installation authentication failed")
        );
      },
    },
  }),
);
