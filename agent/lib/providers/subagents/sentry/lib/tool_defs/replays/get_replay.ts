import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const get_replay = defineTool({
  description:
    "Get full details for a session replay — duration, error count, URLs, user info, browser/OS, and segment count.",
  access: { risk: "read" },
  input: z.strictObject({
    replay_id: z.string().describe("Replay ID"),
  }),
  execute: async ({ replay_id }) => {
    const result = await sentryCall(
      "getReplay",
      sentry.getOrganizationReplay({
        path: {
          organization_id_or_slug: sentryOrg(),
          replay_id,
        },
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
