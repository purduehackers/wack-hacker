import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";
import { guildInvites, summarizeInvite } from "../../invites.ts";

export const list_invites = defineTool({
  access: { risk: "read", minRole: "admin" },
  description:
    "List all active server invites with their codes, channels, creators, usage counts, and expiry dates.",
  input: empty,
  execute: async () => {
    const rest = discordRest();
    const response = discordResponse(
      guildInvites,
      await rest.get(Routes.guildInvites(DISCORD_GUILD_ID)),
      "list guild invites",
    );
    if (Result.isError(response)) return response;
    return response.value.map((invite) => ({
      ...summarizeInvite(invite),
      channel: invite.channel,
      inviter: invite.inviter ?? wireNull,
      uses: invite.uses,
      temporary: invite.temporary,
    }));
  },
});
