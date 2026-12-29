/** @fileoverview Only the MCP service principal can call the fixed guild reader. */
import { defineTool, type DynamicContext } from "eve/tools";

import { botIdentity, discordRead, type DiscordReader } from "../../shared/access.ts";
import type { ReadFeed } from "../../shared/event-feed.ts";
import { discordId } from "../../shared/policy.ts";
import {
  calendarCredentials,
  calendarInput,
  calendarPrincipal,
  calendarUnavailable,
  guildCalendar,
  hackNights,
  readCalendar,
} from "../lib/calendar.ts";

type Session = DynamicContext["session"];

function serviceCall(session: Session) {
  const { current, initiator, steeredBy } = session.auth;
  return (
    !session.parent &&
    !session.schedule &&
    !steeredBy?.length &&
    [current, initiator].every(
      (caller) =>
        caller?.authenticator === calendarPrincipal.authenticator &&
        caller.principalType === calendarPrincipal.principalType &&
        caller.principalId === calendarPrincipal.principalId,
    )
  );
}

/** Discord returns private events too. Filter those before Eve records a tool result. */
export async function listEvents(
  input: unknown,
  session: Session,
  signal: AbortSignal,
  identity: DiscordReader = discordRead,
  schedule?: ReadFeed,
) {
  const provider = calendarCredentials();
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  const id = discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID).data;
  const valid = () =>
    !signal.aborted &&
    serviceCall(session) &&
    token === process.env.DISCORD_BOT_TOKEN?.trim() &&
    id === process.env.DISCORD_BOT_CLIENT_ID &&
    provider?.DISCORD_MCP_TOKEN === calendarCredentials()?.DISCORD_MCP_TOKEN;
  if (!provider || !token || !id || !valid() || !calendarInput.safeParse(input).success)
    return calendarUnavailable;
  const self = botIdentity.safeParse(await identity("/users/@me")).data;
  if (self?.id !== id || !valid()) return calendarUnavailable;
  const records = await readCalendar(token, signal, schedule);
  const calendar = guildCalendar.safeParse(records).data;
  if (!valid() || !calendar || calendar.some((entry) => entry.entity_type === 3 && entry.entity_id))
    return calendarUnavailable;
  const result = hackNights({ events: records });
  return result.type === "json" ? result.value : calendarUnavailable;
}

export default defineTool({
  availableInSubagents: false,
  annotations: { readOnlyHint: true },
  description: "List guild-wide Hack Night scheduled events for Purdue Hackers.",
  inputSchema: calendarInput,
  execute(input, { session, abortSignal }) {
    return listEvents(input, session, abortSignal);
  },
});
