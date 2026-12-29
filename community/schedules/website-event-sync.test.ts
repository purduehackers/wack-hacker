import { expect, test } from "bun:test";

import { Result } from "better-result";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { Transient } from "../../shared/core/errors.ts";
import { wireNull } from "../../shared/core/json.ts";
import { getRedis, closeRedis } from "../core/redis/loopback.ts";
import { reserveEventWrite } from "./website-event-sync-claim.ts";
import { syncWebsiteEvents, websiteEvent } from "./website-event-sync.ts";

const now = new Date("2027-01-01T00:00:00Z");
const night = {
  id: 42,
  name: "Hack Night 5.0",
  eventType: "HackNight",
  slug: "5-0",
  start: "2027-01-02T01:00:00Z",
  end: "2027-01-02T05:00:00Z",
  published: true,
};

test("malformed rich text children leave adjacent text, paragraphs and the CMS link intact", () => {
  const description = {
    root: {
      children: [
        { type: "paragraph", children: [{ text: "Hello" }, { text: 3 }, { text: "!" }] },
        { type: "paragraph", children: [{ text: "Bring a project." }] },
      ],
    },
  };
  expect(websiteEvent({ ...night, description }, now)).toMatchObject({
    status: "ok",
    value: {
      options: {
        description:
          "Hello!\nBring a project.\n\nhttps://events.purduehackers.com/events/hacknight/5-0#cms-event-42",
      },
    },
  });
  expect(websiteEvent({ ...night, end: night.start }, now).status).toBe("error");
});

test("an ambiguous write skips duplicate rows and leaves later events eligible", async () => {
  const draft = { ...night, id: 43, name: "Hack Night 5.1", published: false };
  const workshop = { ...night, id: 44, name: "Workshop", slug: "workshop" };
  const published: string[] = [];
  const attempted: string[] = [];
  const result = await syncWebsiteEvents(
    {
      sync: true,
      renew: async () => true,
      redis: { set: async () => "OK" },
      cms: {
        listUpcomingEvents: () => Promise.resolve(Result.ok([night, night, draft, workshop])),
        publishEvent: (event) => {
          published.push(String(event.id));
          return Promise.resolve(Result.ok(undefined));
        },
      },
      events: {
        list: () => Promise.resolve(Result.ok([])),
        create: ({ name, description }) => {
          attempted.push(name);
          if (name === night.name) {
            return Promise.resolve(
              Result.err(new Transient({ operation: "create event", detail: "timeout" })),
            );
          }
          return Promise.resolve(
            Result.ok({
              name,
              description: description ?? "",
              scheduledStartTimestamp: Date.parse(workshop.start),
            }),
          );
        },
      },
    },
    now,
  );
  expect(result.status).toBe("error");
  expect(published).toEqual([]);
  expect(attempted).toEqual([night.name, workshop.name]);
});

function scenario(published = true) {
  const claims = new Set<string>();
  const actions: string[] = [];
  const existing: { name: string; description: string; scheduledStartTimestamp: number }[] = [];
  const deps: Parameters<typeof syncWebsiteEvents>[0] = {
    sync: true,
    renew: async () => true,
    redis: {
      set: async (key, _value, options) => {
        expect(options?.nx).toBe(true);
        if (claims.has(key)) return wireNull;
        claims.add(key);
        return "OK";
      },
    },
    cms: {
      listUpcomingEvents: async () => Result.ok([{ ...night, published }]),
      publishEvent: async () => {
        actions.push("publish");
        return Result.ok(undefined);
      },
    },
    events: {
      list: async () => Result.ok(existing),
      create: async (options) => {
        actions.push("create");
        const event = {
          name: options.name,
          description: options.description ?? "",
          scheduledStartTimestamp: Date.parse(night.start),
        };
        existing.push(event);
        return Result.ok(event);
      },
    },
  };
  return { claims, actions, existing, deps };
}

test("an owned guild publishes the nearest valid Hack Night and creates one scheduled event", async () => {
  const box = scenario(false);
  const result = await syncWebsiteEvents(box.deps, now);
  expect(result.status).toBe("ok");
  expect(box.actions).toEqual(["publish", "create"]);
  expect(box.claims.size).toBe(2);
  expect(box.existing[0]?.description).toContain("#cms-event-42");
});

test("no sync owner or a stale lease blocks both publication and creation", async () => {
  for (const published of [true, false]) {
    const box = scenario(published);
    await syncWebsiteEvents({ ...box.deps, sync: false }, now);
    expect(box.claims.size).toBe(0);
    const stopped = await syncWebsiteEvents(
      { ...box.deps, renew: async () => !box.claims.size },
      now,
    );
    expect(stopped.status).toBe("error");
    expect(box.actions).toEqual([]);
  }
});

test("a stale list after a lost create cannot repeat the same effect on a later scheduled occurrence", async () => {
  const box = scenario();
  const events = {
    ...box.deps.events,
    create: async () => {
      box.actions.push("unknown");
      return Result.err(new Transient({ operation: "create", detail: "timeout" }));
    },
  };
  await syncWebsiteEvents({ ...box.deps, events }, now);
  const repeated = await syncWebsiteEvents(box.deps, new Date(now.getTime() + 86_400_000));
  expect(repeated.status).toBe("error");
  expect(box.actions).toEqual(["unknown"]);
  box.existing.push({
    name: "Renamed",
    description: "https://events.purduehackers.com/events/moved#cms-event-42",
    scheduledStartTimestamp: 0,
  });
  expect((await syncWebsiteEvents(box.deps, now)).status).toBe("ok");
  expect(box.actions).toEqual(["unknown"]);
});

test("an official event URL or matching manual event prevents duplicate creation", async () => {
  for (const prior of [
    {
      name: "Other",
      description: "https://events.purduehackers.com/events/hacknight/5-0",
      scheduledStartTimestamp: 0,
    },
    {
      name: night.name.toUpperCase(),
      description: "",
      scheduledStartTimestamp: Date.parse(night.start),
    },
  ]) {
    const box = scenario();
    box.existing.push(prior);
    expect((await syncWebsiteEvents(box.deps, now)).status).toBe("ok");
    expect(box.actions).toEqual([]);
  }
});

test("do not publish malformed or distant drafts", async () => {
  for (const change of [
    { end: night.start },
    { start: "2027-01-10T00:00:00Z", end: "2027-01-11T00:00:00Z" },
    { published: undefined },
  ]) {
    const box = scenario(false);
    const cms = {
      ...box.deps.cms,
      listUpcomingEvents: async () => Result.ok([{ ...night, published: false, ...change }]),
    };
    await syncWebsiteEvents({ ...box.deps, cms }, now);
    expect(box.actions).toEqual([]);
  }
});

test("a CMS timeout cannot trigger Discord creation without confirmation of publication", async () => {
  const box = scenario(false);
  const missing = {
    ...box.deps.cms,
    publishEvent: async () => {
      box.actions.push("ambiguous");
      return Result.err(new Transient({ operation: "publish", detail: "unknown" }));
    },
  };
  expect((await syncWebsiteEvents({ ...box.deps, cms: missing }, now)).status).toBe("error");
  expect((await syncWebsiteEvents(box.deps, now)).status).toBe("error");
  expect(box.actions).toEqual(["ambiguous"]);
  const observed = { ...box.deps.cms, listUpcomingEvents: async () => Result.ok([night]) };
  expect((await syncWebsiteEvents({ ...box.deps, cms: observed }, now)).status).toBe("ok");
  expect(box.actions).toEqual(["ambiguous", "create"]);
});

test.skipIf(!process.env.REDIS_TEST_URL)(
  "reservation survives gateway replacement and does not conflate CMS and Discord writes",
  async () => {
    const url = process.env.REDIS_TEST_URL ?? "";
    const id = crypto.randomUUID();
    const records = ["publish", "create", "rsvp"].map((kind) =>
      ["events", DISCORD_GUILD_ID, kind, id].join(":"),
    );
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await getRedis({ url }).del(...records);
      closeRedis();
    });
    const start = Date.now() + 120_000;
    const enter = (effect: "create" | "rsvp" | "publish") =>
      reserveEventWrite(
        { redis: getRedis({ url }), renew: async () => true },
        effect,
        id,
        start,
        Date.now(),
      );
    const outcomes = await Promise.all([
      enter("publish"),
      enter("rsvp"),
      enter("create"),
      enter("create"),
    ]);
    expect(outcomes.filter((result) => Result.isOk(result) && result.value)).toHaveLength(3);
    closeRedis();
    for (const op of ["publish", "rsvp", "create"] as const) {
      expect(await enter(op)).toMatchObject({ status: "ok", value: false });
    }
    for (const key of records)
      expect(await getRedis({ url }).pttl(key)).toBeGreaterThan(86_400_000);
  },
);
