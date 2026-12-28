import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { accountId, cloudflare } from "../../client.ts";

export const send_email = defineTool({
  description:
    "Send one transactional email from a verified sending domain. Irreversible. The From address must belong to a domain onboarded for Email Sending — check with list_sending_subdomains if unsure. For CRM outreach use the outreach subagent's send_outreach_email instead, which also records the send against the contact.",
  access: { risk: "destructive", confirm: "second-party" },
  input: z.strictObject({
    from: z.email().describe("Must be on a domain onboarded for Email Sending"),
    to: z.array(z.email()).min(1).max(50),
    subject: z.string().min(1),
    text: z.string().min(1).describe("Plain-text body"),
    html: z.string().min(1).exactOptional(),
    reply_to: z.email().exactOptional(),
    cc: z.array(z.email()).exactOptional(),
    bcc: z.array(z.email()).exactOptional(),
  }),
  execute: async (message) => {
    const result = await cloudflare().emailSending.send({ ...message, account_id: accountId() });
    // Cloudflare reports permanent bounces even on successful HTTP requests.
    return {
      message_id: result.message_id,
      delivered: result.delivered,
      queued: result.queued,
      permanent_bounces: result.permanent_bounces,
    };
  },
});
