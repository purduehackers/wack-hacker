import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { discordSnowflakeSchema } from "../../constants.ts";
import { eventSchema } from "../../events.ts";

export const delete_event = defineTool({
  access: { risk: "destructive" },
  description:
    "Delete a scheduled event. This is irreversible and will notify users who have indicated interest.",
  input: z.strictObject({ event_id: discordSnowflakeSchema }),
  execute: async (input) => {
    const rest = discordRest();
    const event = discordResponse(
      eventSchema,
      await rest.get(Routes.guildScheduledEvent(DISCORD_GUILD_ID, input.event_id)),
      "get guild scheduled event",
    );
    if (Result.isError(event)) return event;
    await rest.delete(Routes.guildScheduledEvent(DISCORD_GUILD_ID, input.event_id));
    return { success: true, deleted: event.value.name };
  },
});
