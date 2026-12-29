/** @fileoverview The dedicated bearer can only read the projected guild calendar. */
import { timingSafeEqual } from "node:crypto";

import { extractBearerToken } from "eve/channels/auth";
import { mcpChannel } from "eve/channels/mcp";

import { wireNull } from "../../shared/wire.ts";
import { calendarCredentials, calendarPrincipal, calendarRoute } from "../lib/calendar.ts";

/** Eve checks this credential again for discovery and for each individual call. */
export function calendarAuth(request: Request) {
  const secret = calendarCredentials()?.DISCORD_MCP_TOKEN;
  const bearer = extractBearerToken(request.headers.get("authorization"));
  if (!secret || !bearer) return wireNull;
  const token = Buffer.from(bearer);
  const expected = Buffer.from(secret);
  return token.length === expected.length && timingSafeEqual(token, expected)
    ? calendarPrincipal
    : wireNull;
}

export default mcpChannel({
  route: calendarRoute,
  agent: false,
  auth: calendarAuth,
  tools: { include: ["list_events"] },
});
