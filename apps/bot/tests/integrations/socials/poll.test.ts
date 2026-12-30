import { expect, mock, test } from "bun:test";

import { RateLimited } from "@wack/io/errors.ts";
import { stored } from "@wack/io/json.ts";
import { Result } from "better-result";

import { pollSocialSource } from "../../../integrations/socials/poll.ts";
import { createSocialStore, socialStateSchema } from "../../../integrations/socials/store.ts";
import type { SocialState } from "../../../integrations/socials/store.ts";
import type { SocialPost, SocialSource } from "../../../integrations/socials/types.ts";

const now = Date.parse("2026-10-10T12:00:00Z");
const baseline: SocialState = {
  version: 1,
  account: "feed",
  baselineAt: now - 120_000,
  checkedAt: now - 60_000,
  pollRetryAt: 0,
  knownIds: ["known"],
  pending: [],
};

function post(id: string, publishedAt: number): SocialPost {
  return {
    id,
    title: id,
    url: `https://blog.purduehackers.com/${id}/`,
    text: "",
    publishedAt: new Date(publishedAt).toISOString(),
  };
}

function fixture(read: SocialSource["read"], initial: unknown = baseline, ownsLease = true) {
  let raw = initial;
  const writes: unknown[] = [];
  const release = mock(async () => 1);
  const store = createSocialStore(
    {
      set: async () => "OK",
      get: async () => raw,
      eval: async (_script, keys, args) => {
        if (keys.length === 1) return release();
        if (!ownsLease) return 0;
        raw = args[1];
        writes.push(stored(socialStateSchema).safeParse(raw).data);
        return 1;
      },
    },
    "test",
  );
  const source: SocialSource = {
    id: "blog",
    name: "Blog",
    profileUrl: "https://blog.purduehackers.com/",
    account: baseline.account,
    history: "window",
    read,
  };
  return {
    run: (time = now) => store.run(source, (lease) => pollSocialSource(source, lease, time)),
    writes,
    release,
  };
}

test("polling queues new posts once, oldest first, with the checkpoint in the same write", async () => {
  const first = post("first", baseline.baselineAt);
  const latest = post("latest", now);
  const read = mock(async (_since: Date) =>
    Result.ok([latest, first, post("known", now), first, post("old", baseline.baselineAt - 1)]),
  );
  const check = fixture(read);
  expect(await check.run()).toEqual(Result.ok());
  expect(read).toHaveBeenCalledWith(new Date(baseline.baselineAt));
  expect(check.writes).toEqual([
    {
      ...baseline,
      checkedAt: now,
      knownIds: ["known", "old", "first", "latest"],
      pending: [first, latest].map((entry) => ({ post: entry, attempts: 0, retryAt: now })),
    },
  ]);
  expect(check.release).toHaveBeenCalledTimes(1);
});

test("the provider delay blocks another read without advancing the checkpoint", async () => {
  const rateLimit = new RateLimited({ service: "blog", retryAfterMs: 90_000 });
  const read = mock(async () => Result.err(rateLimit));
  const check = fixture(read);
  expect(await check.run()).toEqual(Result.err(rateLimit));
  expect(check.writes).toEqual([{ ...baseline, pollRetryAt: now + 90_000 }]);
  expect(await check.run(now + 89_999)).toEqual(Result.ok());
  expect(read).toHaveBeenCalledTimes(1);
  expect(await check.run(now + 90_000)).toEqual(Result.err(rateLimit));
  expect(read).toHaveBeenCalledTimes(2);
});

test("an expired lease cannot save a checkpoint", async () => {
  const check = fixture(async () => Result.ok([]), baseline, false);
  expect(await check.run()).toMatchObject({ status: "error", error: { _tag: "Transient" } });
  expect(check.writes).toHaveLength(0);
  expect(check.release).toHaveBeenCalledTimes(1);
});

test("a different account cannot reuse the stored baseline", async () => {
  const read = mock(async () => Result.ok([]));
  const check = fixture(read, { ...baseline, account: "other" });
  expect(await check.run()).toMatchObject({ status: "error", error: { _tag: "RecoveryRequired" } });
  expect(read).not.toHaveBeenCalled();
  expect(check.writes).toHaveLength(0);
});

test("a gap in a rolling feed requires recovery before queueing new posts", async () => {
  const check = fixture(async () => Result.ok([post("new", now)]));
  expect(await check.run()).toMatchObject({ status: "error", error: { _tag: "RecoveryRequired" } });
  expect(check.writes).toHaveLength(0);
});

test("a future timestamp aborts the entire batch", async () => {
  const check = fixture(async () =>
    Result.ok([post("valid", baseline.checkedAt), post("future", now + 300_001)]),
  );
  expect(await check.run()).toMatchObject({ status: "error", error: { _tag: "InvalidInput" } });
  expect(check.writes).toHaveLength(0);
});
