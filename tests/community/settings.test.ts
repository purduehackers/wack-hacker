/** @fileoverview Check community permissions without loading any conversation credentials. */
import { expect, test } from "bun:test";

import { devverId, wackHackerId } from "../../community/core/discord/constants.ts";
import { modes } from "../../community/features.ts";
import { channelPolicy, organizerDestination, settings } from "../../community/settings.ts";
import { pilot } from "./fixture.ts";

const app = {
  DISCORD_BOT_CLIENT_ID: devverId,
  DISCORD_BOT_TOKEN: "fixture",
  REDIS_URL: "redis://127.0.0.1",
};
const room = pilot.parent;
const other = "100000000000000006";
const config = { ...app, DISCORD_CHANNEL_IDS: room, ORGANIZER_CHANNEL_IDS: room };

test("the community bot can run alone with either Discord identity", () => {
  for (const id of [devverId, wackHackerId]) {
    const current = settings.parse({
      ...app,
      COMMUNITY_CHANNEL_IDS: room,
      DISCORD_BOT_CLIENT_ID: id,
    });
    expect(current.DISCORD_BOT_CLIENT_ID).toBe(id);
    expect(current.DISCORD_CHANNEL_IDS).toEqual([room]);
    expect(channelPolicy(room, current).capabilities).toEqual(["public.read", "public.create"]);
    expect(channelPolicy(other, current).capabilities).toEqual([]);
  }
});

test("private community commands require explicit grants and an approved parent", () => {
  const inherited = settings.parse(config);
  expect(organizerDestination(room, inherited)).toBe(true);
  expect(channelPolicy(room, inherited).capabilities).not.toContain("organization.write");
  const override = settings.parse({
    ...config,
    COMMUNITY_CHANNEL_IDS: other,
    COMMUNITY_ORGANIZER_CHANNEL_IDS: other,
    COMMUNITY_PERMISSIONS: JSON.stringify({ [other]: ["organization.read", "organization.write"] }),
  });
  expect(organizerDestination(room, override)).toBe(false);
  expect(organizerDestination(other, override)).toBe(true);
  expect(channelPolicy(other, override).capabilities).toEqual([
    "organization.read",
    "organization.write",
  ]);
  expect(settings.safeParse({ ...config, COMMUNITY_CHANNEL_IDS: "" }).success).toBe(false);
  expect(settings.safeParse({ ...config, COMMUNITY_ORGANIZER_CHANNEL_IDS: other }).success).toBe(
    false,
  );
  for (const permissions of [["organization.write"], ["workspace.virtual"]]) {
    expect(
      settings.safeParse({
        ...app,
        COMMUNITY_CHANNEL_IDS: room,
        COMMUNITY_PERMISSIONS: JSON.stringify({ [room]: permissions }),
      }).success,
    ).toBe(false);
  }
});

test("community switches stay independent from conversational features", () => {
  const current = settings.parse({
    ...config,
    COMMUNITY_CHANNEL_IDS: room + "," + other,
    COMMUNITY_CHANNEL_MODES: JSON.stringify({
      [room]: { events: "shadow", threading: "off" },
      [other]: "off",
    }),
    WACK_CONVERSATION: "not a community setting",
  });
  expect(modes(current.COMMUNITY_CHANNEL_MODES, room)).toEqual({
    commands: "live",
    events: "shadow",
    threading: "off",
  });
  expect(modes(current.COMMUNITY_CHANNEL_MODES, other)).toEqual({
    commands: "off",
    events: "off",
    threading: "off",
  });
  expect(
    settings.safeParse({ ...config, COMMUNITY_CHANNEL_MODES: JSON.stringify({ [other]: "live" }) })
      .success,
  ).toBe(false);
});
