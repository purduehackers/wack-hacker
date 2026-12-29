import { expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { wireNull } from "../../shared/core/json.ts";
import { portfolio } from "./commit-overflow-portfolio.ts";
import { SITE } from "./commit-overflow.ts";

const owner = "1300000000000000002";
const thread = "1300000000000000003";
const threadUrl = `https://discord.com/channels/${DISCORD_GUILD_ID}/${thread}`;
const secret = "s".repeat(32);
const start = "2026-12-21";
const today = "2026-12-23";
const dates = { season: "2026", start, today, end: "2027-01-11" };
const aggregate = {
  ...dates,
  goal: 1000,
  badge: 10,
  projects: 20,
  builderDays: 50,
  updates: 87,
  badges: 0,
  activity: [{ day: today, builders: 11, updates: 23 }],
  page: SITE,
};
const recent = [
  { message: "1300000000000000004", day: start, content: "First post" },
  {
    message: "1300000000000000005",
    day: today,
    content: "@everyone [test](https://fake.test)\n🌎",
  },
].map((post) => ({
  ...post,
  posted: Date.parse(post.day),
  link: threadUrl + "/" + post.message,
  attachments: 0,
  image: wireNull,
}));
const profile = {
  ...dates,
  handle: "builder",
  displayName: "Builder",
  thread,
  threadUrl,
  page: SITE + "/@builder",
  title: "My project",
  description: "First draft",
  url: wireNull,
  avatar: SITE + "/api/avatar/builder.png",
  cover: wireNull,
  coverDithered: false,
  created: Date.parse(start),
  stats: { current: 1, longest: 1, total: 2 },
  updates: 2,
  goal: 10,
  activity: [
    { day: start, updates: 1 },
    { day: today, updates: 1 },
  ],
  recent,
};

function fixture(response: Response) {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const serve = async (url: string | Request | URL, init?: RequestInit) => {
    requests.push({
      url: url instanceof Request ? url.url : url instanceof URL ? url.href : url,
      init,
    });
    return response;
  };
  const redis = { sismember: mock(async (key: string) => Number(key.includes("opted-in"))) };
  const deps = { redis, secret, fetch: Object.assign(serve, { preconnect: fetch.preconnect }) };
  return { requests, deps };
}

test("public progress signs only the aggregate request and caps the goal percentage", async () => {
  const { requests, deps } = fixture(Response.json(aggregate));
  const result = await portfolio("progress", owner, deps);
  expect(result.status).toBe("ok");
  if (result.isErr()) return;
  expect(result.value).toContain("50/1000 builder-days (5%)");
  expect(result.value).toContain("11 builders posted 23 updates");
  expect(result.value).toContain(SITE);
  expect(result.value).not.toContain(owner);
  expect(deps.redis.sismember).not.toHaveBeenCalled();
  expect(requests).toHaveLength(1);
  const [{ url, init } = {}] = requests;
  expect(url).toBe(SITE + "/api/discord");
  const body = JSON.stringify({ action: "community" });
  expect(init).toMatchObject({
    method: "POST",
    body,
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
  });
  const headers = new Headers(init?.headers);
  const stamp = headers.get("x-commit-time");
  expect(stamp).toMatch(/^\d+$/u);
  expect(headers.get("x-commit-signature")).toBe(
    createHmac("sha256", secret)
      .update(stamp + "." + body)
      .digest("hex"),
  );
  const passed = fixture(Response.json({ ...aggregate, builderDays: 1001 }));
  expect(await portfolio("progress", owner, passed.deps)).toMatchObject({
    value: expect.stringContaining("(100%)"),
  });
});

test("published updates sign the caller's identity and show newest links first", async () => {
  const { requests, deps } = fixture(Response.json(profile));
  const result = await portfolio("updates", owner, deps);
  expect(requests[0]?.init?.body).toBe(JSON.stringify({ action: "profile", owner }));
  expect(result.status).toBe("ok");
  if (result.isErr()) return;
  expect(result.value).toContain(profile.page);
  expect(result.value).toContain(threadUrl + "/1300000000000000005");
  expect(result.value.indexOf(today)).toBeLessThan(result.value.indexOf(start));
  expect(result.value).toContain("First post");
  expect(result.value).not.toMatch(/@everyone|https:\/\/fake|@here/u);
});

test("missing profile and missing updates provide separate next steps", async () => {
  const missing = fixture(Response.json(wireNull));
  expect(await portfolio("updates", owner, missing.deps)).toMatchObject({
    value: expect.stringContaining("No public project yet"),
  });
  const empty = fixture(Response.json({ ...profile, recent: [], updates: 0 }));
  expect(await portfolio("updates", owner, empty.deps)).toMatchObject({
    value: expect.stringContaining("react with 🟩"),
  });
});

test("a publishing opt-out blocks both a pending request and a late response", async () => {
  for (const late of [false, true]) {
    const { requests, deps } = fixture(Response.json(profile));
    deps.redis.sismember.mockImplementation(async (key) =>
      Number(key.includes("opted-in") || late === requests.length > 0),
    );
    const reply = await portfolio("updates", owner, deps);
    expect(reply).toMatchObject({ value: expect.stringContaining("publishing is off") });
    expect(requests).toHaveLength(Number(late));
  }
});

test("failed checks cannot contact the provider or leak diagnostics", async () => {
  const { requests, deps } = fixture(Response.json(profile));
  expect((await portfolio("progress", owner, { ...deps, secret: undefined })).isErr()).toBe(true);
  expect((await portfolio("updates", "another user", deps)).isErr()).toBe(true);
  deps.redis.sismember.mockRejectedValueOnce(new Error(secret));
  const result = await portfolio("updates", owner, deps);
  expect(result.isErr()).toBe(true);
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(requests).toHaveLength(0);
});

test("malformed, oversized and mismatched receipts never reach Discord", async () => {
  for (const response of [
    Response.json({ ...profile, threadUrl: "https://example.com" }),
    Response.json({ ...profile, thread: owner }),
    Response.json({ ...profile, page: SITE + "/@other" }),
    Response.json({
      ...profile,
      recent: recent.map((post) => ({ ...post, link: threadUrl + "/" + owner })),
    }),
    Response.json({ ...profile, recent: recent.map((post) => ({ ...post, day: "2026-02-31" })) }),
    Response.json({ ...profile, description: "a".repeat(128_000) }),
    Response.json({ ...profile, extra: secret }),
    Response.json(profile, { status: 403 }),
    new Response("not JSON"),
  ]) {
    const { requests, deps } = fixture(response);
    const result = await portfolio("updates", owner, deps);
    expect(result.isErr()).toBe(true);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  for (const record of [
    { ...aggregate, page: "https://example.com" },
    { ...aggregate, updates: -1 },
    { ...aggregate, season: "@everyone" },
  ]) {
    const sample = fixture(Response.json(record));
    expect((await portfolio("progress", owner, sample.deps)).isErr()).toBe(true);
  }
});
