/** @fileoverview Project public Discord events without channel data, locations or subscriber information. */

import { z } from "zod";

import { guildId } from "../../lib/access.ts";
import { discordId } from "../../lib/policy.ts";

export const calendarUnavailable = { error: "Couldn't verify the Discord event schedule." };
const calendarEvent = z.object({
  id: discordId,
  guild_id: z.literal(guildId),
  channel_id: discordId.nullable(),
  entity_type: z.literal([1, 2, 3]),
  status: z.literal([1, 2, 3, 4]),
  name: z.string().min(1).max(100),
  scheduled_start_time: z.iso.datetime({ offset: true }),
});
const calendar = z.object({ events: z.array(calendarEvent).max(500) });
const listing = z
  .strictObject({
    id: discordId,
    guild_id: z.literal(guildId),
    name: calendarEvent.shape.name,
    scheduled_start_time: calendarEvent.shape.scheduled_start_time,
    source: z.string(),
  })
  .refine((entry) => entry.source === "https://discord.com/events/" + guildId + "/" + entry.id, {
    path: ["source"],
  });
export const discordEventReceipt = z.strictObject({ events: z.array(listing) });

/** Channel-bound events require separate visibility checks. Titles remain untrusted evidence. */
export function publicCalendar(input: unknown, now: Date) {
  const records = calendar.safeParse(input).data?.events;
  if (!records) return calendarUnavailable;
  return {
    events: records
      .filter(
        (entry) =>
          entry.entity_type === 3 &&
          !entry.channel_id &&
          entry.status === 1 &&
          Date.parse(entry.scheduled_start_time) > now.getTime(),
      )
      .map(({ id, guild_id, name, scheduled_start_time }) => ({
        id,
        guild_id,
        name,
        scheduled_start_time,
        source: "https://discord.com/events/" + guildId + "/" + id,
      })),
  };
}
