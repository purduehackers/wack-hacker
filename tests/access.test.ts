import { expect, test } from "bun:test";

import {
  discordAuth,
  guildId,
  hasCapability,
  isConnectionUrl,
  sessionCapability,
} from "../shared/access.ts";
import { wireNull } from "../shared/wire.ts";
import { organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();

test("only a verified guild organizer can discover organization reads", () => {
  expect(hasCapability(organizer, "organization.read")).toBe(true);
  for (const denied of [
    undefined,
    wireNull,
    { ...organizer, authenticator: "other" },
    { ...organizer, principalType: "app" },
    { ...organizer, principalId: "00000000000000000" },
    { ...organizer, principalId: "18446744073709551616" },
    { ...organizer, attributes: { guildId } },
    { ...organizer, attributes: { guildId, organizer: "true" } },
    { ...organizer, attributes: { ...organizer.attributes, organizer: ["true"] } },
    { ...organizer, attributes: { ...organizer.attributes, guildId: "100000000000000002" } },
    discordAuth({ ...pilot, parent: "100000000000000007" }),
    discordAuth({ ...pilot, thread: "18446744073709551616" }),
  ])
    expect(hasCapability(denied, "organization.read")).toBe(false);
});

test("steering and role loss cannot borrow an earlier organizer's credentials", () => {
  const initial = { current: organizer, initiator: organizer };
  const member = discordAuth({ ...pilot, organizer: false });
  const other = discordAuth({ ...pilot, owner: "100000000000000008" });
  const name = "organization.read";
  expect(sessionCapability(initial, name)).toBe(true);
  expect(sessionCapability({ ...initial, current: member }, name)).toBe(false);
  expect(sessionCapability({ ...initial, current: other }, name)).toBe(false);
  expect(sessionCapability({ ...initial, steeredBy: [organizer, member] }, name)).toBe(false);
  expect(sessionCapability({ ...initial, steeredBy: [other] }, name)).toBe(false);
  expect(sessionCapability({ ...initial, initiator: wireNull }, name)).toBe(false);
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
