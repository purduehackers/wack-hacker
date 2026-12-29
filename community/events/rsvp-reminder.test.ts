/** @fileoverview Test the subscriber and provider boundaries without opening a Discord connection. */
import { expect, test } from "bun:test";

import { Result } from "better-result";
import {
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
  type MessageCreateOptions,
} from "discord.js";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { Transient } from "../../shared/core/errors.ts";
import { wireNull } from "../../shared/core/json.ts";
import { deliverReminder } from "./rsvp-reminder.ts";

const url = "https://events.purduehackers.com/events/hack-night/5-0";
const luma = "https://lu.ma/ph-meetup";
const listing = {
  guildId: DISCORD_GUILD_ID,
  id: "100000000000000001",
  name: "Hack Night 5.0",
  entityType: GuildScheduledEventEntityType.External,
  privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
  description: "https://lu.ma/other\n" + url + "#cms-event-42",
  entityMetadata: wireNull,
  channelId: wireNull,
  status: GuildScheduledEventStatus.Scheduled,
  scheduledStartTimestamp: Date.now() + 86_400_000,
};

function fixture() {
  const claims = new Set<string>();
  const observed: string[] = [];
  const posts: MessageCreateOptions[] = [];
  const settings: Parameters<typeof deliverReminder>[0] = {
    sync: false,
    rsvpEventIds: [listing.id],
    renew: async () => true,
    redis: {
      set: async (key, _value, options) => {
        expect(options?.nx).toBe(true);
        expect(options?.px).toBeGreaterThan(86_400_000);
        if (claims.has(key)) return wireNull;
        claims.add(key);
        return "OK";
      },
    },
    cms: {
      getEventLumaUrl: async (id) => {
        observed.push(String(id));
        return Result.ok(luma);
      },
    },
    reporter: { emit() {}, captureDefect() {} },
  };
  const attendee = {
    id: "100000000000000002",
    bot: false,
    interested: async () => true,
    send: async (payload: MessageCreateOptions) => posts.push(payload),
  };
  return { settings, attendee, claims, observed, posts };
}

test("the official CMS link wins and one interested user receives at most one private reminder", async () => {
  const box = fixture();
  const send = (id: string) => deliverReminder(box.settings, listing, { ...box.attendee, id });
  await Promise.all([send(box.attendee.id), send(box.attendee.id)]);
  expect(box.observed).toEqual(["42", "42"]);
  expect(box.posts).toHaveLength(1);
  const first = box.posts[0];
  expect(first?.content).toContain(luma);
  expect(first?.content).not.toContain("other");
  expect(first?.allowedMentions).toEqual({ parse: [] });
  expect(first?.enforceNonce).toBe(true);
  await send("100000000000000003");
  expect(box.posts).toHaveLength(2);
  expect(box.posts[1]?.nonce).not.toBe(first?.nonce);
});

test("a missing CMS record falls back to the marked event, with no unrelated link or marker", async () => {
  const box = fixture();
  const cms = {
    getEventLumaUrl: async () =>
      Result.err(new Transient({ operation: "CMS", detail: "unavailable" })),
  };
  await deliverReminder({ ...box.settings, cms }, listing, box.attendee);
  expect(box.posts[0]?.content).toContain(url);
  expect(box.posts[0]?.content).not.toMatch(/lu\.ma|#cms-event/);
});

test("credentials and lookalike RSVP URLs never reach the subscriber", async () => {
  const box = fixture();
  await deliverReminder(
    box.settings,
    {
      ...listing,
      description:
        "https://ph@lu.ma/private https://lu.ma.evil.test/event https://events.purduehackers.com.invalid/test",
    },
    box.attendee,
  );
  expect(box.posts[0]?.content).toContain("https://events.purduehackers.com");
  expect(box.posts[0]?.content).not.toMatch(/lu\.ma|evil|invalid/);
});

test("changing the event, destination, attendee, or lease fences reminders", async () => {
  const box = fixture();
  for (const change of [
    { id: "100000000000000003" },
    { guildId: "other" },
    { channelId: "100000000000000005" },
    { status: GuildScheduledEventStatus.Canceled },
    { scheduledStartTimestamp: Date.now() - 60_000 },
    { entityType: GuildScheduledEventEntityType.Voice },
  ])
    await deliverReminder(box.settings, { ...listing, ...change }, box.attendee);
  await deliverReminder(box.settings, listing, { ...box.attendee, bot: true });
  expect(box.observed).toHaveLength(0);
  await deliverReminder(box.settings, listing, { ...box.attendee, interested: async () => false });
  expect(box.claims.size).toBe(0);
  const fenced = await deliverReminder(
    { ...box.settings, renew: async () => !box.claims.size },
    listing,
    box.attendee,
  );
  expect(fenced.status).toBe("error");
  expect(box.posts).toHaveLength(0);
});
