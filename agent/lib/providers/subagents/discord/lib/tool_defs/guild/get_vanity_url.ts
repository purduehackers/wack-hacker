import { Routes } from "discord-api-types/v10";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";
import { vanitySchema } from "../../guild.ts";

export const get_vanity_url = defineTool({
  access: { risk: "read" },
  description:
    "Get the Discord server's vanity invite URL (e.g. discord.gg/purduehackers) if one is configured. Returns code and usage count.",
  input: empty,
  execute: async () => {
    const rest = discordRest();
    return discordResponse(
      vanitySchema,
      await rest.get(Routes.guildVanityUrl(DISCORD_GUILD_ID)),
      "get guild vanity URL",
    ).map((vanity) =>
      vanity.code === null
        ? { configured: false }
        : {
            configured: true,
            code: vanity.code,
            url: `https://discord.gg/${vanity.code}`,
            uses: vanity.uses,
          },
    );
  },
});
