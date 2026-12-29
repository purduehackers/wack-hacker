/** @fileoverview The pilot bot can see private events. Only a guild-wide Hack Night may reach Eve. */
import { Result } from "better-result";
import { defineDynamic, defineTool, type DynamicContext } from "eve/tools";
import { z } from "zod";

import {
  guildId,
  recheckCapability,
  sessionCapability,
  type DiscordReader,
} from "../../shared/access.ts";
import { discordId } from "../../shared/policy.ts";
import { wireNull } from "../../shared/wire.ts";
import { discordConfigured, discordEventReceipt, guildCalendar } from "../connections/discord.ts";
import { eventFeed } from "../lib/event-feed.ts";

const endpoint =
  "https://discord.com/api/v10/guilds/" + guildId + "/scheduled-events?with_user_count=false";
const request = z.strictObject({});
const unavailable = { error: "Couldn't verify the Discord event schedule." };
type Session = DynamicContext["session"];
type Reader = {
  membership: DiscordReader;
  schedule: (url: string, options: RequestInit) => Promise<Response>;
};

function available(session: Session) {
  return (
    !session.parent &&
    !session.schedule &&
    !!process.env.DISCORD_BOT_TOKEN?.trim() &&
    discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID).success &&
    sessionCapability(session.auth, "public.read") &&
    !(discordConfigured() && sessionCapability(session.auth, "organization.read"))
  );
}

/** Keep only a version number from an untrusted title. Never echo descriptions or subscriber lists. */
function projection(input: unknown, now: Date) {
  const records = guildCalendar.safeParse(input).data;
  if (!records) return unavailable;
  const next = records
    .filter(
      (entry) =>
        entry.entity_type === 3 &&
        !entry.channel_id &&
        !entry.entity_id &&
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
  return receipt.success ? receipt.data : unavailable;
}

/** Bind the bot credential to the identity checked at dispatch, independent of the website. */
export async function discordHackNight(
  session: Session,
  signal: AbortSignal,
  now: Date,
  reader?: Reader,
) {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  const identity = process.env.DISCORD_BOT_CLIENT_ID;
  const valid = () =>
    !signal.aborted &&
    identity === process.env.DISCORD_BOT_CLIENT_ID &&
    token === process.env.DISCORD_BOT_TOKEN?.trim() &&
    available(session);
  if (
    !token ||
    !valid() ||
    !(await recheckCapability(session.auth.current, "public.read", reader?.membership)) ||
    !valid()
  )
    return unavailable;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  const read = reader?.schedule ?? fetch;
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
  if (Result.isError(response) || timeout.aborted || !valid()) return unavailable;
  return projection(response.value, now);
}

const tool = defineTool({
  availableInSubagents: false,
  annotations: { readOnlyHint: true },
  description:
    "Find the next guild-wide Hack Night scheduled on Purdue Hackers Discord. Cite the source and use Indianapolis local time. An empty list means no matching upcoming listing. Check the events website separately.",
  inputSchema: request,
  execute(input, { session, abortSignal }) {
    if (!request.safeParse(input).success) return unavailable;
    return discordHackNight(session, abortSignal, new Date());
  },
});

export default defineDynamic(({ session }) => (available(session) ? tool : wireNull));
