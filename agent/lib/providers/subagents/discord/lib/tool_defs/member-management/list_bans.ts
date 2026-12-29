import { makeURLSearchParams } from "@discordjs/rest";
import { Result } from "better-result";
import { Routes, type RESTGetAPIGuildBansQuery } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { discordSnowflakeSchema } from "../../constants.ts";
import { userNameSchema } from "../../members.ts";

const bansSchema = z.array(z.object({ user: userNameSchema, reason: z.string().nullish() }));

export const list_bans = defineTool({
  access: { risk: "read", minRole: "admin" },
  description:
    "List banned users in the Discord server. Returns user ID, username, and ban reason. Paginated via before/after cursors (snowflake IDs).",
  input: z.strictObject({
    limit: z.int().min(1).max(1_000).optional(),
    before: discordSnowflakeSchema.optional(),
    after: discordSnowflakeSchema.optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const query: RESTGetAPIGuildBansQuery = { limit: input.limit ?? 100 };
    if (input.before !== undefined) query.before = input.before;
    if (input.after !== undefined) query.after = input.after;
    const bans = discordResponse(
      bansSchema,
      await rest.get(Routes.guildBans(DISCORD_GUILD_ID), { query: makeURLSearchParams(query) }),
      "list guild bans",
    );
    if (Result.isError(bans)) return bans;
    return bans.value.map(({ user, reason }) => ({
      userId: user.id,
      username: user.global_name ?? user.username,
      reason: reason ?? wireNull,
    }));
  },
});
