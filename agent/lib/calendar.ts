/** @fileoverview Expose only the next public Hack Night from Discord MCP. */
import { z } from "zod";

import { guildId } from "../../shared/access.ts";
import { discordId } from "../../shared/policy.ts";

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
    name: z.string().regex(/^Hack Night(?: \d{1,4}(?:\.\d{1,4}){0,2})?$/u),
    scheduled_start_time: calendarEvent.shape.scheduled_start_time,
    source: z.string(),
  })
  .refine((entry) => entry.source === "https://discord.com/events/" + guildId + "/" + entry.id, {
    path: ["source"],
  });
export const discordEventReceipt = z.strictObject({ events: z.array(listing).max(1) });

/** Keep only a version number from an untrusted title. Never echo descriptions or subscriber lists. */
export function publicCalendar(input: unknown, now: Date) {
  const records = calendar.safeParse(input).data?.events;
  if (!records) return calendarUnavailable;
  const next = records
    .filter(
      (entry) =>
        entry.entity_type === 3 &&
        !entry.channel_id &&
        entry.status === 1 &&
        /^hack\s*night\b/iu.test(entry.name) &&
        Date.parse(entry.scheduled_start_time) > now.getTime(),
    )
    .sort(
      (left, right) =>
        Date.parse(left.scheduled_start_time) - Date.parse(right.scheduled_start_time),
    )[0];
  if (!next) return { events: [] };
  const version = /^hack\s*night\s+(\d{1,4}(?:\.\d{1,4}){0,2})\b/iu.exec(next.name)?.[1];
  const receipt = discordEventReceipt.safeParse({
    events: [
      {
        id: next.id,
        guild_id: guildId,
        name: version ? "Hack Night " + version : "Hack Night",
        scheduled_start_time: next.scheduled_start_time,
        source: "https://discord.com/events/" + guildId + "/" + next.id,
      },
    ],
  });
  return receipt.success ? receipt.data : calendarUnavailable;
}
