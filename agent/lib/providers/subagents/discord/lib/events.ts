import { GuildScheduledEventEntityType, GuildScheduledEventStatus } from "discord-api-types/v10";
import { z } from "zod";

import { wireNull } from "../../../../../../shared/core/json.ts";
import { discordSnowflakeSchema, isoDateTime } from "./constants.ts";

export const eventSchema = z.object({
  id: discordSnowflakeSchema,
  name: z.string(),
  description: z.string().nullish(),
  scheduled_start_time: isoDateTime,
  scheduled_end_time: isoDateTime.nullable(),
  status: z.enum(GuildScheduledEventStatus),
  entity_type: z.enum(GuildScheduledEventEntityType),
  channel_id: discordSnowflakeSchema.nullable(),
  entity_metadata: z.object({ location: z.string().optional() }).nullable(),
  user_count: z.int().nonnegative().optional(),
  creator_id: discordSnowflakeSchema.nullish(),
  image: z.string().nullish(),
});

/** Return the same event fields for list, create and edit. */
export function summarizeEvent(event: z.output<typeof eventSchema>) {
  return {
    id: event.id,
    name: event.name,
    description: event.description ?? wireNull,
    scheduledStartAt: event.scheduled_start_time,
    scheduledEndAt: event.scheduled_end_time,
    status: event.status,
    entityType: event.entity_type,
    channelId: event.channel_id,
    location: event.entity_metadata?.location ?? wireNull,
    userCount: event.user_count ?? wireNull,
    creatorId: event.creator_id ?? wireNull,
    image: event.image
      ? `https://cdn.discordapp.com/guild-events/${event.id}/${event.image}.png`
      : wireNull,
  };
}
