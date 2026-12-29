/** @fileoverview Compare two independent Hack Night records without connecting to either service. */
import { expect, test } from "bun:test";

import { panic } from "better-result";
import {
  type FetchGuildScheduledEventsOptions,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
} from "discord.js";

import { auditEvent, checkedNight } from "../gateway/event-audit.ts";
import { guildId } from "../shared/access.ts";
import { wireNull } from "../shared/wire.ts";

const now = Date.parse("2027-01-10T00:00:00Z");
const page = {
  name: "Hack Night 7.13",
  slug: "7.13",
  eventType: "hack-night",
  published: true,
  start: "2027-01-16T01:00:00Z",
  location_name: "HIVE",
};
const website = "https://events.purduehackers.com/events/hack-night/7.13";
const listing = {
  id: "100000000000000011",
  guildId,
  name: page.name,
  scheduledStartTimestamp: Date.parse(page.start),
  channelId: wireNull,
  entityType: GuildScheduledEventEntityType.External,
  privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
  status: GuildScheduledEventStatus.Scheduled,
  entityMetadata: { location: "BHEE 129" },
  description: website + "#cms-event-82",
};
const feed = async () => Response.json({ docs: [page] });
type Entry = Parameters<typeof auditEvent>[0]["guild"]["scheduledEvents"];
type Candidate =
  Awaited<ReturnType<Entry["fetch"]>> extends ReadonlyMap<string, infer T> ? T : never;

function room(...entries: Candidate[]) {
  return {
    guildId,
    guild: {
      scheduledEvents: {
        async fetch(options: FetchGuildScheduledEventsOptions) {
          expect(options).toEqual({ cache: false, withUserCount: false });
          return new Map(entries.map((entry) => [entry.id, entry]));
        },
      },
    },
  };
}

test("a review draft cites both sources, uses Purdue time and deduplicates by evidence", async () => {
  const initial = await auditEvent(room(listing), now, async (endpoint, options) => {
    const url = URL.parse(endpoint);
    expect(url?.origin).toBe("https://events.purduehackers.com");
    expect(url?.pathname).toBe("/api/events");
    expect(url?.searchParams.get("where[start][greater_than]")).toBe(new Date(now).toISOString());
    expect(options).toMatchObject({ method: "GET", credentials: "omit", redirect: "error" });
    expect(options.headers).toBeUndefined();
    return feed();
  });
  expect(initial?.key).toMatch(/^[a-f0-9]{48}$/u);
  expect(initial?.text).toContain("HIVE");
  expect(initial?.text).toContain("BHEE 129");
  expect(initial?.text).toContain("Jan 15");
  expect(initial?.text).toContain("8:00 PM EST");
  expect(initial?.text).toContain("Draft");
  expect(initial?.text).toContain(website);
  expect(initial?.text).toContain("https://discord.com/events/" + guildId + "/" + listing.id);
  expect(await auditEvent(room({ ...listing, description: "unrelated" }), now + 500, feed)).toEqual(
    initial,
  );
  const equivalent = await auditEvent(
    room({ ...listing, entityMetadata: { location: " bhee  129 " } }),
    now,
    feed,
  );
  expect(equivalent?.key).toBe(initial?.key);
  const changed = await auditEvent(
    room({ ...listing, scheduledStartTimestamp: listing.scheduledStartTimestamp + 60_000 }),
    now,
    feed,
  );
  expect(changed?.key).not.toBe(initial?.key);
  expect(changed?.text).toContain("8:01 PM EST");
});

test("equivalent times and room spellings never generate a discrepancy", async () => {
  const current = { ...listing, entityMetadata: { location: " hive " } };
  const us = async () => Response.json({ docs: [{ ...page, start: "2027-01-15T20:00:00-05:00" }] });
  expect(await auditEvent(room(current), now, us)).toBeUndefined();
  expect(await checkedNight(room(current), now, us)).toContain("8:00 PM EST in `HIVE`");
  expect(await checkedNight(room(listing), now, us)).toBeUndefined();
  const wrongDay = {
    ...current,
    scheduledStartTimestamp: listing.scheduledStartTimestamp + 86_400_000,
  };
  const mismatch = await auditEvent(room(wrongDay), now, us);
  expect(mismatch?.text).toContain("Jan 15");
  expect(mismatch?.text).toContain("Jan 16");
});

test("an ambiguous, private or unrelated record cannot drive an organizer draft", async () => {
  const other = { ...listing, id: "100000000000000012" };
  expect(await auditEvent(room(listing, other), now, feed)).toBeUndefined();
  for (const change of [
    { guildId: other.id },
    { id: "bad" },
    { name: "Hack Night 7.130" },
    { description: website + "0" },
    { name: "Hack Night" },
    { channelId: other.id },
    { entityType: GuildScheduledEventEntityType.Voice },
    { scheduledStartTimestamp: now },
    { scheduledStartTimestamp: now + 30_000 },
    { scheduledStartTimestamp: Number.MAX_SAFE_INTEGER },
    { status: GuildScheduledEventStatus.Canceled },
  ])
    expect(await auditEvent(room({ ...listing, ...change }), now, feed)).toBeUndefined();
  for (const change of [
    { published: false },
    { eventType: "workshop" },
    { start: new Date(now).toISOString() },
    { start: new Date(now + 30_000).toISOString() },
    { slug: ".." },
    { name: "Hack Night 7.12" },
  ])
    expect(
      await auditEvent(room(listing), now, async () =>
        Response.json({ docs: [{ ...page, ...change }] }),
      ),
    ).toBeUndefined();
});

test("untrusted strings and unavailable sources do not reach a draft", async () => {
  const unsafe = {
    ...listing,
    name: "Hack Night 7.13: @everyone",
    entityMetadata: { location: "<@100000000000000011>" },
    description: "@here",
    scheduledStartTimestamp: listing.scheduledStartTimestamp + 60_000,
  };
  const mismatch = await auditEvent(room(unsafe), now, feed);
  expect(mismatch?.text).toContain("8:01 PM EST");
  expect(mismatch?.text).not.toContain("@");
  const failure = async () => panic("private provider failure");
  expect(await auditEvent(room(listing), now, failure)).toBeUndefined();
  expect(
    await auditEvent({ guildId, guild: { scheduledEvents: { fetch: failure } } }, now, feed),
  ).toBeUndefined();
  expect(await auditEvent({ ...room(listing), guildId: listing.id }, now, failure)).toBeUndefined();
  expect(
    await auditEvent(room(listing), now, async () =>
      Response.json({ docs: [page] }, { status: 503 }),
    ),
  ).toBeUndefined();
});
