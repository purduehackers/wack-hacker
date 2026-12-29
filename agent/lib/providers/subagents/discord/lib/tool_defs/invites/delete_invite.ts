import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { UpstreamError } from "../../../../../../../../shared/core/errors.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { discordSnowflakeSchema, reason } from "../../constants.ts";
import { inviteCode } from "../../invites.ts";

const inviteOwner = z.object({
  code: inviteCode,
  guild: z.object({ id: discordSnowflakeSchema }).optional(),
});

export const delete_invite = defineTool({
  access: { risk: "destructive", minRole: "admin" },
  description:
    "Revoke an active invite by its code. Use list_invites first to find available codes.",
  input: z.strictObject({
    code: inviteCode,
    reason: reason.optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const route = Routes.invite(input.code);
    const invite = discordResponse(inviteOwner, await rest.get(route), "get invite");
    if (Result.isError(invite)) return invite;
    if (invite.value.code !== input.code || invite.value.guild?.id !== DISCORD_GUILD_ID) {
      return Result.err(
        new UpstreamError({
          service: "Discord",
          status: 403,
          detail: "invite is outside the managed guild",
        }),
      );
    }
    await rest.delete(route, { reason: input.reason });
    return { success: true, deleted: input.code };
  },
});
