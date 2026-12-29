import { Result } from "better-result";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordRest } from "../../client.ts";
import { memberId } from "../../constants.ts";
import { guildMember, summarizeMember } from "../../members.ts";

export const get_member = defineTool({
  access: { risk: "read" },
  description:
    "Get detailed information about a server member including their roles, join date, nickname, avatar, and boost status. Use search_members first if you only have a name.",
  input: z.strictObject({ member_id: memberId }),
  execute: async (input) => {
    const member = await guildMember(discordRest(), input.member_id);
    if (Result.isError(member)) {
      return member.error.status === 404 ? { error: "Member not found" } : member;
    }
    const { user, avatar, premium_since } = member.value;
    return {
      ...summarizeMember(member.value),
      premiumSince: premium_since ?? wireNull,
      avatar: avatar
        ? `https://cdn.discordapp.com/guilds/${DISCORD_GUILD_ID}/users/${user.id}/${avatar}.png`
        : user.avatar
          ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
          : wireNull,
    };
  },
});
