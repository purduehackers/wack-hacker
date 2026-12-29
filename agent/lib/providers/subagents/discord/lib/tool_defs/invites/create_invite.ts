import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { channelId, reason } from "../../constants.ts";
import { postGuildInvite } from "../../invites.ts";

export const create_invite = defineTool({
  access: { risk: "destructive", minRole: "admin" },
  description:
    "Create a new server invite for a specific channel. Returns the invite code and URL.",
  input: z.strictObject({
    channel_id: channelId,
    max_age: z.int().min(0).max(604_800).optional(),
    max_uses: z.int().min(0).max(100).optional(),
    temporary: z.boolean().optional(),
    unique: z.boolean().optional(),
    reason: reason.optional(),
  }),
  execute: async (input) => {
    const invite = await postGuildInvite(
      input.channel_id,
      {
        max_age: input.max_age,
        max_uses: input.max_uses,
        temporary: input.temporary,
        unique: input.unique,
      },
      input.reason,
    );
    if (Result.isError(invite)) return invite;
    return {
      ...invite.value.link,
      channelId: input.channel_id,
      temporary: invite.value.temporary,
    };
  },
});
