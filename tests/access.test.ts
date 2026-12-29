import { expect, test } from "bun:test";

import type { SessionAuthContext } from "eve/context";

import { canUseConnections, canUseTools, guildId, isConnectionUrl } from "../shared/access.ts";
import { wireNull } from "../shared/wire.ts";

const organizer: SessionAuthContext = {
  authenticator: "discord",
  principalType: "user",
  principalId: "100000000000000001",
  attributes: { guildId, organizer: "true" },
};

test("only the verified guild organizer has tool access", () => {
  expect(canUseTools(organizer)).toBe(true);
  for (const denied of [
    undefined,
    wireNull,
    { ...organizer, authenticator: "other" },
    { ...organizer, principalType: "app" },
    { ...organizer, principalId: "00000000000000000" },
    { ...organizer, principalId: "18446744073709551616" },
    { ...organizer, attributes: { guildId } },
    { ...organizer, attributes: { guildId, organizer: ["true"] } },
    { ...organizer, attributes: { guildId: "100000000000000002", organizer: "true" } },
  ])
    expect(canUseTools(denied)).toBe(false);
});

test("steering and role loss cannot borrow an earlier organizer's credentials", () => {
  const initial = { current: organizer, initiator: organizer };
  const member = { ...organizer, attributes: { guildId, organizer: "false" } };
  expect(canUseConnections(initial)).toBe(true);
  expect(canUseConnections({ ...initial, current: member })).toBe(false);
  expect(canUseConnections({ ...initial, steeredBy: [organizer, member] })).toBe(false);
});

test("missing, plaintext and credential-bearing MCP URLs fail closed", () => {
  expect(isConnectionUrl("https://cms.purduehackers.com/api/mcp")).toBe(true);
  for (const value of [
    undefined,
    "",
    "http://example.com",
    "https://key@example.com",
    "https://example.com/mcp?key=fake",
  ]) {
    expect(isConnectionUrl(value)).toBe(false);
  }
});
