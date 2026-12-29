import { Result } from "better-result";
import { ChannelType, Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { channelSchema, summarizeChannel, threadSchema } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";

/** Threads have their own listing and do not need a layout position. */
const layoutEntry = z.union([
  threadSchema.pick({ id: true, type: true }),
  channelSchema.extend({ position: z.int() }),
]);

export const list_channels = defineTool({
  access: { risk: "read" },
  description:
    "List all channels in the Discord server, organized by category. Returns channel IDs, names, types, topics, and positions. Use this to find the right channel before sending messages or performing channel operations.",
  input: empty,
  execute: async () => {
    const rest = discordRest();

    const all = discordResponse(
      z.array(layoutEntry),
      await rest.get(Routes.guildChannels(DISCORD_GUILD_ID)),
      "list guild channels",
    );
    if (Result.isError(all)) return all;
    const channels = all.value
      .filter((entry) => "position" in entry)
      .toSorted((a, b) => a.position - b.position);
    const categories = channels.filter((entry) => entry.type === ChannelType.GuildCategory);
    const uncategorized = channels.filter(
      (entry) => entry.type !== ChannelType.GuildCategory && !entry.parent_id,
    );
    const groups = categories.map((category) => ({
      category: { id: category.id, name: category.name, position: category.position },
      channels: channels.filter((entry) => entry.parent_id === category.id).map(summarizeChannel),
    }));
    if (uncategorized.length === 0) return groups;
    return [...groups, { category: wireNull, channels: uncategorized.map(summarizeChannel) }];
  },
});
