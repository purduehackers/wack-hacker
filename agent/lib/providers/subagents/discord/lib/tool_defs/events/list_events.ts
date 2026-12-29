import { makeURLSearchParams } from "@discordjs/rest";
import { Routes, type RESTGetAPIGuildScheduledEventsQuery } from "discord-api-types/v10";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";
import { eventSchema, summarizeEvent } from "../../events.ts";

export const list_events = defineTool({
  access: { risk: "read" },
  description:
    "List all scheduled events in the server. Returns event details including name, description, times, type, location, and attendee count.",
  input: empty,
  execute: async () => {
    const rest = discordRest();
    return discordResponse(
      eventSchema.array(),
      await rest.get(Routes.guildScheduledEvents(DISCORD_GUILD_ID), {
        query: makeURLSearchParams<RESTGetAPIGuildScheduledEventsQuery>({
          with_user_count: true,
        }),
      }),
      "list guild scheduled events",
    ).map((items) => items.map(summarizeEvent));
  },
});
