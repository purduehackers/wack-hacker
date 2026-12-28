import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { channelId, reason } from "../../constants.ts";
import { postGuildInvite } from "../../invites.ts";

export const add_member_to_platform = defineTool({
  access: { risk: "destructive", minRole: "admin" },
  description:
    "Invite a new member to the Discord server by creating a one-time-use invite link. Bot tokens cannot add users directly (that requires OAuth2 with guilds.join scope), so this returns an invite URL that the new member opens to join. Defaults to a single-use invite that expires in 24h.",
  input: z.strictObject({
    channel_id: channelId,
    max_age_seconds: z.int().min(0).max(604_800).optional(),
    max_uses: z.int().min(0).max(100).optional(),
    reason: reason.optional(),
  }),
  execute: async (input) => {
    const invite = await postGuildInvite(
      input.channel_id,
      {
        max_age: input.max_age_seconds ?? 86_400,
        max_uses: input.max_uses ?? 1,
        temporary: false,
        unique: true,
      },
      input.reason,
    );
    return Result.isError(invite) ? invite : invite.value.link;
  },
});
