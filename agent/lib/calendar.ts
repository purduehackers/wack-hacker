/** @fileoverview Read the guild calendar directly and expose only the verified public event. */
import { Result } from "better-result";
import { z } from "zod";

import { guildId } from "../../shared/access.ts";
import { eventFeed, type ReadFeed } from "../../shared/event-feed.ts";
import { discordId } from "../../shared/policy.ts";

const endpoint =
  "https://discord.com/api/v10/guilds/" + guildId + "/scheduled-events?with_user_count=false";
export const calendarUnavailable = { error: "Couldn't verify the Discord event schedule." };
export const calendarEvent = z.object({
  id: discordId,
  guild_id: z.literal(guildId),
  channel_id: discordId.nullable(),
  entity_type: z.literal([1, 2, 3]),
  status: z.literal([1, 2, 3, 4]),
  name: z.string().min(1).max(100),
  scheduled_start_time: z.iso.datetime({ offset: true }),
});
export const guildCalendar = z
  .array(
    calendarEvent.extend({
      privacy_level: z.literal(2),
      entity_id: discordId.nullable(),
    }),
  )
  .max(500);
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

/** The Discord token stays on this origin even if the provider redirects the request. */
export async function readCalendar(token: string, signal: AbortSignal, read: ReadFeed = fetch) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  const response = await Result.tryPromise(async () => {
    const result = await read(endpoint, {
      method: "GET",
      headers: { authorization: "Bot " + token },
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: timeout,
    });
    return eventFeed(result, 256_000);
  });
  return Result.isOk(response) && !timeout.aborted ? response.value : {};
}
