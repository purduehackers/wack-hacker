import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { discordSnowflakeSchema } from "../../constants.ts";
import { autoModRule, summarizeAutoModRule } from "../../moderation.ts";

export const get_auto_mod_rule = defineTool({
  access: { risk: "read" },
  description: "Get full details for a single auto-moderation rule by ID.",
  input: z.strictObject({ rule_id: discordSnowflakeSchema }),
  execute: async (input) => {
    const rest = discordRest();
    return discordResponse(
      autoModRule,
      await rest.get(Routes.guildAutoModerationRule(DISCORD_GUILD_ID, input.rule_id)),
      "get auto moderation rule",
    ).map(summarizeAutoModRule);
  },
});
