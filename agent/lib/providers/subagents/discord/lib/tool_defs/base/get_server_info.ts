import { makeURLSearchParams } from "@discordjs/rest";
import { Routes, type RESTGetAPIGuildQuery } from "discord-api-types/v10";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";
import { serverInfoSchema } from "../../guild.ts";
import { snowflakeCreatedAt } from "../../response.ts";

export const get_server_info = defineTool({
  access: { risk: "read" },
  description:
    "Get Discord server overview: name, member count, channel count, role count, and basic settings. Use this to understand the server at a high level.",
  input: empty,
  execute: async () => {
    const rest = discordRest();
    return discordResponse(
      serverInfoSchema,
      await rest.get(Routes.guild(DISCORD_GUILD_ID), {
        query: makeURLSearchParams<RESTGetAPIGuildQuery>({ with_counts: true }),
      }),
      "get guild",
    ).map((guild) => ({
      id: guild.id,
      name: guild.name,
      memberCount: guild.approximate_member_count,
      presenceCount: guild.approximate_presence_count,
      ownerId: guild.owner_id,
      description: guild.description,
      icon: guild.icon
        ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png`
        : wireNull,
      banner: guild.banner
        ? `https://cdn.discordapp.com/banners/${guild.id}/${guild.banner}.png`
        : wireNull,
      boostLevel: guild.premium_tier,
      boostCount: guild.premium_subscription_count,
      verificationLevel: guild.verification_level,
      createdAt: snowflakeCreatedAt(guild.id),
    }));
  },
});
