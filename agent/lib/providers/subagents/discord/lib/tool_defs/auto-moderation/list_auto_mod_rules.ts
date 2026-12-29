import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";
import { autoModRule, summarizeAutoModRule } from "../../moderation.ts";

export const list_auto_mod_rules = defineTool({
  access: { risk: "read" },
  description:
    "List all auto-moderation rules in the Discord server. Returns rule ID, name, trigger type (keyword, spam, mention, etc.), actions, and enabled status.",
  input: empty,
  execute: async () => {
    const rest = discordRest();
    return discordResponse(
      z.array(autoModRule),
      await rest.get(Routes.guildAutoModerationRules(DISCORD_GUILD_ID)),
      "list auto moderation rules",
    ).map((rules) => rules.map(summarizeAutoModRule));
  },
});
