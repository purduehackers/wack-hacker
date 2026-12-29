import { expect, test } from "bun:test";

import { panic } from "better-result";
import { z } from "zod";

import { guildId } from "../../shared/discord-members.ts";
import { readSaveGrant } from "../core/commit-overflow.ts";
import { jsonCodec, wireNull } from "../core/json.ts";
import type { RedisClient } from "../core/redis/client.ts";
import { closeRedis, getRedis } from "../core/redis/loopback.ts";
import { changeMarker, updateId } from "./commit-overflow-marker.ts";
import { signedRequest } from "./commit-overflow.ts";

const target = {
  parent: "1463772489380401310",
  actor: "100000000000000001",
  owner: "100000000000000001",
  message: "100000000000000002",
  thread: "100000000000000003",
  posted: Date.parse("2026-12-28T00:00:00Z"),
};
const { message, thread } = target;

function fixture() {
  const values = new Map<string, unknown>();
  const expiry = new Map<string, number>();
  const redis: Pick<RedisClient, "get" | "set" | "del"> = {
    get: async (key) => values.get(key),
    set: async (key, entry, options) => {
      if (options?.nx && values.has(key)) return wireNull;
      values.set(key, entry);
      if (options?.ex) expiry.set(key, options.ex);
      return "OK";
    },
    del: async (...keys) => keys.filter((key) => values.delete(key)).length,
  };
  const writes: string[] = [];
  const access = {
    renew: async () => true,
    add: async () => {
      const grant = await readSaveGrant(redis, message);
      writes.push(
        grant?.by === target.actor && grant.thread === thread && grant.owner === target.owner
          ? "marked"
          : "unbound",
      );
    },
    remove: [async () => writes.push((await readSaveGrant(redis, message)) ? "stale" : "removed")],
  };
  return { values, redis, expiry, writes, access };
}

test("an update link cannot target a different project or guild", () => {
  const link = "https://discord.com/channels/" + guildId + "/" + thread + "/" + message;
  expect(updateId(thread, message)).toBe(message);
  expect(updateId(thread, link)).toBe(message);
  expect(updateId(thread, link.replace(guildId, target.actor))).toBeUndefined();
  expect(updateId(thread, link.replace(thread, target.actor))).toBeUndefined();
  expect(updateId(thread, link + "/extra")).toBeUndefined();
});

const endpoint = "https://wack-devver-commit.vercel.app/api/discord";
const secret = "pilot".repeat(10);
const snapshot = jsonCodec(
  z.object({
    owner: z.string(),
    thread: z.string(),
    posts: z.array(z.object({ message: z.string(), author: z.string() })),
  }),
);

test("private save and unsave send only signed synthetic snapshots and never mark Discord", async () => {
  const { redis, values, expiry, writes, access } = fixture();
  const sent: Request[] = [];
  const pilot = {
    url: endpoint,
    secret,
    otherKeys: [],
    request: async (url: string, init: RequestInit) => {
      if (![...values.keys()].some((key) => key.endsWith(":pending")))
        return panic("missing claim");
      const request = new Request(url, init);
      sent.push(request.clone());
      const data = snapshot.parse(await request.text());
      return Response.json({ state: "ok", accepted: data.posts.map((p) => p.message) });
    },
  };
  const site = { ...access, pilot };
  expect(await changeMarker("save", true, target, site, redis)).toContain("confirmed");
  expect([...expiry.values()]).toEqual([86_400]);
  expect(await changeMarker("unsave", true, target, site, redis)).toContain("cleared");
  expect(sent).toHaveLength(2);
  const received = [];
  for (const request of sent) {
    expect(request.url).toBe(endpoint);
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    const body = await request.text();
    for (const value of [
      target.owner,
      target.thread,
      target.message,
      String(target.posted),
      secret,
    ])
      expect(body).not.toContain(value);
    const signature = signedRequest(body, secret, Number(request.headers.get("x-commit-time")));
    expect(request.headers.get("x-commit-signature")).toBe(signature.headers["x-commit-signature"]);
    received.push(snapshot.parse(body));
  }
  const [save, clear] = received;
  expect(save?.thread).toBe(clear?.thread);
  expect(save?.owner).toBe(save?.posts[0]?.author);
  expect(clear?.posts).toEqual([]);
  expect(values.size).toBe(0);
  expect(writes).toEqual([]);
});

test("the pilot blocks public destinations, shared keys and authority loss after claim", async () => {
  const { redis, values, writes, access } = fixture();
  const pilot = {
    url: endpoint,
    secret,
    otherKeys: [],
    request: async () => {
      writes.push("sent");
      return new Response();
    },
  };
  for (const blocked of [
    { ...pilot, url: "https://commit.purduehackers.com/api/discord" },
    { ...pilot, secret: undefined },
    { ...pilot, otherKeys: [secret] },
  ]) {
    expect(
      await changeMarker("save", true, target, { ...access, pilot: blocked }, redis),
    ).toContain("signing key");
  }
  const another = { ...target, parent: "1581759908079214844" };
  expect(await changeMarker("save", true, another, { ...access, pilot }, redis)).toContain(
    "project thread",
  );
  const stale = { ...access, pilot, renew: async () => !values.size };
  expect(await changeMarker("save", true, target, stale, redis)).toContain("verify access");
  expect(values.size).toBe(0);
  expect(writes).toEqual([]);
});

test("unknown and mismatched pilot receipts quarantine the update", async () => {
  for (const response of [
    async () => panic("lost acknowledgement"),
    async () => Response.json({ state: "ok", accepted: [message] }),
    async () => Response.json({ state: "duplicate" }),
    async () => new Response("unauthorized", { status: 401 }),
  ]) {
    const { redis, values, expiry, access } = fixture();
    let sends = 0;
    const pilot = {
      url: endpoint,
      secret,
      otherKeys: [],
      request: async () => {
        sends++;
        return response();
      },
    };
    expect(await changeMarker("save", true, target, { ...access, pilot }, redis)).toContain(
      "review",
    );
    expect(await changeMarker("save", true, target, { ...access, pilot }, redis)).toContain(
      "review",
    );
    expect(await changeMarker("unsave", true, target, { ...access, pilot }, redis)).toContain(
      "review",
    );
    expect(sends).toBe(1);
    expect([...values.keys()]).toEqual([expect.stringContaining(":pending")]);
    expect(expiry.size).toBe(0);
  }
});

test("saving binds the grant before writing and unsaving revokes before removing reactions", async () => {
  const { redis, writes, access } = fixture();
  expect(await changeMarker("save", false, target, access, redis)).toContain("Marked");
  expect(writes).toEqual(["marked"]);
  expect(await changeMarker("unsave", false, target, access, redis)).toContain("Removed");
  expect(writes).toEqual(["marked", "removed"]);
  expect(await readSaveGrant(redis, message)).toBeUndefined();
});

test("a rehearsal uses temporary storage and never grants publication or edits Discord", async () => {
  const { redis, values, expiry, writes, access } = fixture();
  expect(await changeMarker("save", true, target, access, redis)).toContain("Rehearsal");
  expect(await readSaveGrant(redis, message)).toBeUndefined();
  expect([...values.keys()]).toEqual([expect.stringContaining("rehearsal")]);
  expect([...expiry.values()]).toEqual([86_400]);
  expect(await changeMarker("unsave", true, target, access, redis)).toContain("cleared");
  expect(values.size).toBe(0);
  expect(writes).toEqual([]);
});

test("a lost acknowledgement revokes publication and never automatically retries", async () => {
  const { redis, writes, access } = fixture();
  const broken = {
    ...access,
    add: async () => {
      await access.add();
      return panic("lost acknowledgement");
    },
  };
  expect(await changeMarker("save", false, target, broken, redis)).toContain("couldn't confirm");
  expect(writes).toEqual(["marked"]);
  expect(await readSaveGrant(redis, message)).toBeUndefined();
});

test("access lost before or during reservation prevents publication", async () => {
  const { redis, values, writes, access } = fixture();
  const denied = { ...access, renew: async () => false };
  expect(await changeMarker("save", true, target, denied, redis)).toContain("verify access");
  const stale = { ...access, renew: async () => values.size === 0 };
  expect(await changeMarker("save", false, target, stale, redis)).toContain("verify access");
  const failed = { ...access, renew: async () => values.size === 0 || panic("lookup failed") };
  expect(await changeMarker("save", false, target, failed, redis)).toContain("verify access");
  expect(values.size).toBe(0);
  expect(writes).toEqual([]);
});

test("the season cutoff excludes a post exactly at 6 am in Indianapolis", async () => {
  const { redis, values, writes, access } = fixture();
  const late = { ...target, posted: Date.parse("2027-01-12T11:00:00Z") };
  expect(await changeMarker("save", false, late, access, redis)).toContain("season closed");
  expect(values.size).toBe(0);
  expect(writes).toEqual([]);
});

const redisUrl = process.env.REDIS_TEST_URL;
test.skipIf(!redisUrl)(
  "only one pilot worker dispatches and a lost receipt survives restart",
  async () => {
    if (!redisUrl) return panic("Missing disposable test Redis");
    await using cleanup = new AsyncDisposableStack();
    const { access } = fixture();
    const post = { ...target, message: crypto.randomUUID() };
    const claim = [
      "community",
      "rehearsal",
      "commit-overflow",
      post.thread,
      post.message,
      "pending",
    ].join(":");
    const connect = () => getRedis({ url: redisUrl });
    cleanup.defer(() => closeRedis());
    cleanup.defer(async () => {
      await connect().del(claim);
    });
    let attempts = 0;
    const pilot = {
      url: endpoint,
      secret,
      otherKeys: [],
      request: async () => {
        attempts++;
        return panic("acknowledgement lost");
      },
    };
    const run = () => changeMarker("save", true, post, { ...access, pilot }, connect());
    await Promise.all([run(), run()]);
    closeRedis();
    expect(await run()).toContain("review");
    expect(await connect().pttl(claim)).toBe(-1);
    expect(attempts).toBe(1);
  },
);
