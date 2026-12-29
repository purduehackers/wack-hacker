import { Result } from "better-result";
import {
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  Routes,
  type RESTPostAPIGuildScheduledEventJSONBody,
} from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel } from "../../channels.ts";
import { compact, discordResponse, discordRest } from "../../client.ts";
import { discordSnowflakeSchema, httpUrl, isoDateTime } from "../../constants.ts";
import { eventSchema, summarizeEvent } from "../../events.ts";
import { EVENT_IMAGE_MAX_BYTES, imageDataUri } from "../../images.ts";

const EVENT_TYPES = {
  stage: GuildScheduledEventEntityType.StageInstance,
  voice: GuildScheduledEventEntityType.Voice,
  external: GuildScheduledEventEntityType.External,
} as const;

/** Validate the fields for each type of scheduled event. */
const eventCreate = z
  .strictObject({
    name: z.string().trim().min(1).max(100),
    description: z.string().max(1_000).optional(),
    scheduled_start: isoDateTime,
    scheduled_end: isoDateTime.optional(),
    type: z.enum(["voice", "stage", "external"]).default("external"),
    channel_id: discordSnowflakeSchema.optional(),
    location: z.string().trim().min(1).max(100).optional(),
    image: httpUrl.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.type === "external") {
      if (value.location === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["location"],
          message: "external events require a location",
        });
      if (value.scheduled_end === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["scheduled_end"],
          message: "external events require an end time",
        });
      if (value.channel_id !== undefined)
        ctx.addIssue({
          code: "custom",
          path: ["channel_id"],
          message: "external events cannot have a channel",
        });
    } else if (value.channel_id === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["channel_id"],
        message: "voice and stage events require a channel",
      });
    }
  });

export const create_event = defineTool({
  access: { risk: "write" },
  description:
    "Create a scheduled event in the server. Supports voice channel events, stage events, and external (location-based) events. External events require an end time and location.",
  input: eventCreate,
  execute: async (input) => {
    const rest = discordRest();
    if (input.channel_id !== undefined) {
      const channel = await guildChannel(rest, input.channel_id);
      if (Result.isError(channel)) return channel;
    }
    const image =
      input.image === undefined
        ? Result.ok(undefined)
        : await imageDataUri(input.image, EVENT_IMAGE_MAX_BYTES);
    if (Result.isError(image)) return image;
    return discordResponse(
      eventSchema,
      await rest.post(Routes.guildScheduledEvents(DISCORD_GUILD_ID), {
        body: compact<RESTPostAPIGuildScheduledEventJSONBody>({
          name: input.name,
          description: input.description,
          scheduled_start_time: input.scheduled_start,
          scheduled_end_time: input.scheduled_end,
          privacy_level: GuildScheduledEventPrivacyLevel.GuildOnly,
          entity_type: EVENT_TYPES[input.type],
          channel_id: input.channel_id,
          entity_metadata: input.location === undefined ? undefined : { location: input.location },
          image: image.value,
        }),
      }),
      "create guild scheduled event",
    ).map(summarizeEvent);
  },
});
