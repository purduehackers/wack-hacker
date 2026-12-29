/** @fileoverview Public members get a bounded projection of the Discord MCP event list. */
import { defineDynamic, defineTool, type DynamicContext } from "eve/tools";
import { z } from "zod";

import { guildId, recheckCapability, sessionCapability } from "../../shared/access.ts";
import { discordId } from "../../shared/discord-ids.ts";
import { runDiscord } from "../../shared/discord-mcp.ts";
import { wireNull } from "../../shared/wire.ts";
import { calendarUnavailable, publicCalendar } from "../lib/calendar.ts";

function available(session: DynamicContext["session"]) {
  return (
    !session.parent &&
    !session.schedule &&
    !!process.env.DISCORD_BOT_TOKEN?.trim() &&
    discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID).success &&
    sessionCapability(session.auth, "public.read") &&
    !sessionCapability(session.auth, "organization.read")
  );
}

const tool = defineTool({
  availableInSubagents: false,
  annotations: { readOnlyHint: true },
  description:
    "Find the next guild-wide Hack Night on Purdue Hackers Discord. Cite the source in Indianapolis time and check the events website separately.",
  inputSchema: z.strictObject({}),
  async execute(_input, { session, abortSignal }) {
    if (!available(session) || !(await recheckCapability(session.auth.current, "public.read")))
      return calendarUnavailable;
    const output = await runDiscord(
      "list_events",
      { guild_id: guildId, with_user_count: false },
      abortSignal,
    );
    return output.isOk() && !abortSignal.aborted && available(session)
      ? publicCalendar(output.value, new Date())
      : calendarUnavailable;
  },
});
export default defineDynamic(({ session }) => (available(session) ? tool : wireNull));
