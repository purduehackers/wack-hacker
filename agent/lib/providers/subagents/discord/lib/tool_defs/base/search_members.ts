import { makeURLSearchParams } from "@discordjs/rest";
import { Result } from "better-result";
import { Routes, type RESTGetAPIGuildMembersSearchQuery } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { discordSnowflakeSchema } from "../../constants.ts";
import { guildMember, memberSchema, summarizeMember } from "../../members.ts";

const matchesSchema = z.array(memberSchema);

export const search_members = defineTool({
  access: { risk: "read" },
  description:
    "Search for server members by name, nickname, or user ID. Returns member info including roles, join date, and display name. Use this to find a user before performing member operations.",
  input: z.strictObject({
    query: z.string().trim().min(1).max(100),
    limit: z.int().min(1).max(100).default(10),
  }),
  execute: async (input) => {
    const rest = discordRest();
    if (discordSnowflakeSchema.safeParse(input.query).success) {
      const member = await guildMember(rest, input.query);
      if (Result.isError(member)) return member.error.status === 404 ? [] : member;
      return [summarizeMember(member.value)];
    }
    const matches = discordResponse(
      matchesSchema,
      await rest.get(Routes.guildMembersSearch(DISCORD_GUILD_ID), {
        query: makeURLSearchParams<RESTGetAPIGuildMembersSearchQuery>({
          query: input.query,
          limit: input.limit,
        }),
      }),
      "search guild members",
    );
    if (Result.isError(matches)) return matches;
    return matches.value.map(summarizeMember);
  },
});
