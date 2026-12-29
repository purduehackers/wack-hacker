import { Result } from "better-result";
import { z } from "zod";

import { RecoveryRequired } from "../../../../../../../../shared/core/errors.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { accountId, cloudflare } from "../../../../cloudflare/lib/client.ts";
import { notion } from "../../client.ts";
import { OUTREACH_FROM_EMAIL, OUTREACH_REPLY_TO_EMAIL } from "../../constants.ts";
import { checkRecipient } from "../../recipient.ts";

/** Only a successful Cloudflare send can update these tracking fields. */
async function recordSend(pageId: string, messageId: string, sentAt: string): Promise<void> {
  await notion.pages.update({
    page_id: pageId,
    properties: {
      "Last Outreach ID": { rich_text: [{ text: { content: messageId } }] },
      "Outreach Status": { select: { name: "Sent" } },
      "Outreach Last Event At": { date: { start: sentAt } },
    },
  });
}

export const send_outreach_email = defineTool({
  description: `Send one outreach email to one recipient and record the message id on the target Notion row ("Last Outreach ID", "Outreach Status" = Sent, "Outreach Last Event At"). Refuses to send when the row has "Do Not Contact" checked or does not belong to the named CRM data source. Sends from ${OUTREACH_FROM_EMAIL} with ${OUTREACH_REPLY_TO_EMAIL} as Reply-To. For mass campaigns use the broadcasts skill instead.`,
  access: { risk: "destructive", confirm: "second-party" },
  requires: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "NOTION_TOKEN"],
  input: z.strictObject({
    target: z.literal(["company", "contact"]).describe("Which CRM data source owns the page"),
    page_id: z.string().describe("Notion page id of the Company or Contact row"),
    to: z.email().describe("Recipient address — verify it with verify_email first"),
    subject: z.string().min(1),
    text: z.string().min(1).describe("Plain-text body"),
    html: z.string().min(1).exactOptional().describe("Optional HTML body"),
  }),
  execute: async ({ target, page_id, ...message }) => {
    const page = await notion.pages.retrieve({ page_id });
    const allowed = checkRecipient(page, target, page_id);
    if (Result.isError(allowed)) {
      return { sent: false, refused: allowed.error.issues[0] ?? allowed.error.message };
    }

    const { to } = message;
    const result = await cloudflare().emailSending.send({
      account_id: accountId(),
      from: OUTREACH_FROM_EMAIL,
      reply_to: OUTREACH_REPLY_TO_EMAIL,
      ...message,
    });

    // Cloudflare can report a permanent bounce in a successful response.
    if (result.permanent_bounces.includes(to)) {
      return { sent: false, refused: `${to} permanently bounced`, message_id: result.message_id };
    }

    const sentAt = new Date().toISOString();
    const recorded = await Result.tryPromise({
      try: () => recordSend(page_id, result.message_id, sentAt),
      catch: () =>
        new RecoveryRequired({
          operation: "Record outreach email",
          detail: `Cloudflare accepted message ${result.message_id} at ${sentAt} but Notion did not confirm the update`,
          remediation: `Check the outreach fields on page ${page_id} and repair them without resending the email`,
        }),
    });
    if (Result.isError(recorded)) return recorded;
    return {
      sent: true,
      message_id: result.message_id,
      queued: result.queued.includes(to),
      target,
      page_id,
      sent_at: sentAt,
    };
  },
});
