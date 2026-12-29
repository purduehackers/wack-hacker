/** @fileoverview Both calendar views use the same fixed Discord endpoint and bounded response. */
import { Result } from "better-result";
import { z } from "zod";

import { guildId } from "../../shared/access.ts";
import { eventFeed, type ReadFeed } from "../../shared/event-feed.ts";
import { discordId } from "../../shared/policy.ts";

const endpoint =
  "https://discord.com/api/v10/guilds/" + guildId + "/scheduled-events?with_user_count=false";
export const calendarRoute = "/eve/v1/calendar";
const credentials = z.object({
  DISCORD_MCP_URL: z.url({ protocol: /^https$/u }).refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      !url.username &&
      !url.password &&
      url.pathname === calendarRoute &&
      !url.search &&
      !url.hash
    );
  }),
  DISCORD_MCP_TOKEN: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/u)
    .refine(
      (token) =>
        token !== process.env.DISCORD_BOT_TOKEN?.trim() &&
        token !== process.env.AGENT_INGRESS_SECRET?.trim() &&
        token !== process.env.CMS_MCP_TOKEN?.trim(),
    ),
});
export const calendarPrincipal = {
  authenticator: "discord-calendar",
  principalType: "service",
  principalId: "discord-calendar",
  attributes: {},
};
export const calendarInput = z.strictObject({
  guild_id: z.literal(guildId),
  with_user_count: z.literal(false),
});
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
const scheduledEvent = calendarEvent.extend({
  scheduled_end_time: z.iso.datetime({ offset: true }).nullable(),
  entity_metadata: z.object({ location: z.string().max(100).optional() }).nullable(),
});
const schedule = z.object({ events: z.array(scheduledEvent).max(500) });

/** Only a dedicated bearer may authenticate this one reader. */
export function calendarCredentials() {
  return credentials.safeParse(process.env).data;
}

/** This projection also runs before MCP serialization. Never retain hidden records in the raw output. */
export function hackNights(output: unknown) {
  const listing = schedule.safeParse(output).data;
  if (!listing) return { type: "error-text" as const, value: calendarUnavailable.error };
  const events = listing.events.filter(
    (entry) =>
      entry.entity_type === 3 &&
      !entry.channel_id &&
      entry.status <= 2 &&
      /\bhack\s*night\b/iu.test(entry.name),
  );
  return { type: "json" as const, value: { events } };
}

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
