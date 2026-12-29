import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { octokit } from "../../client.ts";
import { env, hookId, repoField, webhookUrl } from "../../constants.ts";

export const update_webhook = defineTool({
  description: `Update a repository webhook's URL, events, secret, or active status. Only provided fields are changed.`,
  access: { risk: "destructive" },
  input: z.strictObject({
    repo: repoField,
    hook_id: hookId,
    url: webhookUrl.exactOptional(),
    content_type: z.enum(["json", "form"]).exactOptional(),
    // GitHub clears the signing secret when the request sends an empty string.
    secret: z.string().min(1).exactOptional(),
    events: z.array(z.string()).exactOptional(),
    active: z.boolean().exactOptional(),
  }),
  execute: async ({ repo, hook_id, active, events, ...config }) => {
    const updateWebhook = octokit().rest.repos.updateWebhook;
    const request: Parameters<typeof updateWebhook>[0] = { owner: env.GITHUB_ORG, repo, hook_id };
    if (active !== undefined) request.active = active;
    if (events !== undefined) request.events = events;
    if (Object.keys(config).length > 0) request.config = config;
    const { data } = await updateWebhook(request);
    return JSON.stringify({
      id: data.id,
      active: data.active,
      events: data.events,
    });
  },
});
