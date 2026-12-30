import { expect, test } from "bun:test";

import { stored } from "@wack/io/json.ts";
import type { RedisClient } from "@wack/io/redis.ts";
import { z } from "zod";

import { createInstagramCredentials } from "../../../integrations/socials/credentials.ts";
import type { SocialFetch } from "../../../integrations/socials/types.ts";

const accountId = "123";
const bootstrapToken = "fixture-bootstrap";
const identity = { user_id: accountId, username: "purduehackers" };
const initial = { accountId, namespace: "fixture", bootstrapToken };
const due = { revision: "v1", phase: "bootstrap", refreshAt: 0 };

function fixture() {
  const records = new Map<string, unknown>();
  const redis: Pick<RedisClient, "get" | "set" | "eval"> = {
    get: async (key) => records.get(key),
    set: async (key, value, options) => {
      expect(options).toEqual({ nx: true });
      if (!records.has(key)) records.set(key, value);
      return "OK";
    },
    eval: async (_script, [key], [revision, value]) => {
      if (!key) return 0;
      const state = stored(z.object({ revision: z.string() })).safeParse(records.get(key));
      if (!state.success || state.data.revision !== revision) return 0;
      records.set(key, value);
      return 1;
    },
  };
  const calls: string[] = [];
  const request: SocialFetch = async (url, init) => {
    calls.push(url.pathname);
    expect(url.origin).toBe("https://graph.instagram.com");
    expect(init.redirect).toBe("error");
    if (url.pathname.endsWith("/me")) return Response.json(identity);
    expect(url.pathname).toBe("/refresh_access_token");
    expect(url.searchParams.get("access_token")).toBe(bootstrapToken);
    return Response.json({ access_token: "fixture-refreshed", expires_in: 60_000 });
  };
  const config = { ...initial, redis, request, allowRefresh: true };
  const seed = async () => {
    const credentials = createInstagramCredentials(config);
    expect(await credentials.refresh()).toMatchObject({ status: "ok" });
    expect(calls).toHaveLength(0);
    const [key] = records.keys();
    expect(key).not.toContain(bootstrapToken);
    expect(JSON.stringify(records.get(key ?? ""))).not.toContain(bootstrapToken);
    records.set(key ?? "", due);
    return credentials;
  };
  return { calls, config, records, seed };
}

test("read-only and invalid credentials never touch Redis or the provider", async () => {
  const { calls, config, records } = fixture();
  let reads = 0;
  const redis = { ...config.redis, get: async () => ++reads };
  const credentials = createInstagramCredentials({ ...initial, request: config.request, redis });
  expect(await credentials.current()).toMatchObject({ status: "ok", value: bootstrapToken });
  expect(await credentials.refresh()).toMatchObject({
    status: "error",
    error: { _tag: "Forbidden" },
  });
  const invalid = createInstagramCredentials({
    ...config,
    redis,
    bootstrapToken: bootstrapToken + "\r",
  });
  for (const result of [await invalid.current(), await invalid.refresh()]) {
    expect(result).toMatchObject({ status: "error", error: { _tag: "RecoveryRequired" } });
    expect(JSON.stringify(result)).not.toContain(bootstrapToken);
  }
  expect(reads).toBe(0);
  expect(records.size).toBe(0);
  expect(calls).toHaveLength(0);
});

test("only one worker can rotate a due credential and the replacement survives restarts", async () => {
  const { calls, config, seed } = fixture();
  const credentials = await seed();
  const attempts = await Promise.all([credentials.refresh(), credentials.refresh()]);
  expect(attempts.map((result) => result.status).sort()).toEqual(["error", "ok"]);
  const restarted = createInstagramCredentials(config);
  expect(await restarted.refresh()).toMatchObject({ status: "ok" });
  expect(await restarted.current()).toMatchObject({ status: "ok", value: "fixture-refreshed" });
  expect(calls.filter((path) => path === "/refresh_access_token")).toHaveLength(1);
  const replacement = createInstagramCredentials({
    ...config,
    bootstrapToken: "fixture-replacement",
  });
  expect(await replacement.current()).toMatchObject({ status: "ok", value: "fixture-replacement" });
});

test("a lost lease stops rotation after identity verification", async () => {
  const { calls, seed } = fixture();
  const credentials = await seed();
  expect(await credentials.refresh(async () => false)).toMatchObject({
    status: "error",
    error: { _tag: "Transient" },
  });
  expect(calls).toEqual(["/v26.0/me"]);
  expect(await credentials.current()).toMatchObject({ status: "ok", value: bootstrapToken });
});

test("an invalid replacement or a lost response quarantines rotation across restarts", async () => {
  for (const response of [
    () => Response.json({ access_token: "fixture-secret invalid", expires_in: 60_000 }),
    () => new Response("fixture-secret", { status: 503 }),
    () => new Response("fixture-secret", { status: 408 }),
    () => Response.redirect("https://example.com/?access_token=fixture-secret"),
  ]) {
    const { calls, config, seed } = fixture();
    await seed();
    let attempts = 0;
    const credentials = createInstagramCredentials({
      ...config,
      request: async (url) => {
        if (url.pathname.endsWith("/me")) return Response.json(identity);
        attempts++;
        return response();
      },
    });
    const restarted = createInstagramCredentials(config);
    for (const result of [
      await credentials.refresh(),
      await restarted.refresh(),
      await restarted.current(),
    ]) {
      expect(result).toMatchObject({ status: "error", error: { _tag: "RecoveryRequired" } });
      expect(JSON.stringify(result)).not.toContain("fixture-secret");
      expect(JSON.stringify(result)).not.toContain(bootstrapToken);
    }
    expect(attempts).toBe(1);
    expect(calls).toHaveLength(0);
    const replacement = createInstagramCredentials({
      ...config,
      bootstrapToken: "fixture-replacement",
    });
    expect(await replacement.current()).toMatchObject({
      status: "ok",
      value: "fixture-replacement",
    });
  }
});

test("an explicit rate limit releases the claim and preserves the prior token", async () => {
  const { config, seed } = fixture();
  await seed();
  const credentials = createInstagramCredentials({
    ...config,
    request: async (url) =>
      url.pathname.endsWith("/me")
        ? Response.json(identity)
        : new Response("fixture-secret", { status: 429, headers: { "retry-after": "60" } }),
  });
  const result = await credentials.refresh();
  expect(result).toMatchObject({
    status: "error",
    error: { _tag: "RateLimited", retryAfterMs: 60_000 },
  });
  expect(JSON.stringify(result)).not.toContain("fixture-secret");
  expect(await credentials.current()).toMatchObject({ status: "ok", value: bootstrapToken });
});

test("expired or malformed stored credentials fail before network access", async () => {
  const { calls, records, seed } = fixture();
  const credentials = await seed();
  for (const state of [
    { ...due, phase: "active", token: "fixture-expired", expiresAt: 1 },
    { ...due, phase: "active", token: "fixture-unsafe\n", expiresAt: Date.now() + 1_000_000 },
    { ...due, phase: "active", expiresAt: Date.now() + 1_000_000 },
  ]) {
    for (const key of records.keys()) records.set(key, state);
    for (const result of [await credentials.current(), await credentials.refresh()]) {
      expect(result).toMatchObject({ status: "error", error: { _tag: "RecoveryRequired" } });
      expect(JSON.stringify(result)).not.toContain("fixture-");
    }
  }
  expect(calls).toHaveLength(0);
});

test("a changed credential cannot be overwritten after the provider responds", async () => {
  const { calls, config, seed, records } = fixture();
  await seed();
  const credentials = createInstagramCredentials({
    ...config,
    request: async (url, init) => {
      const response = await config.request(url, init);
      if (url.pathname === "/refresh_access_token") {
        for (const key of records.keys()) records.set(key, { ...due, revision: "another-worker" });
      }
      return response;
    },
  });
  expect(await credentials.refresh()).toMatchObject({
    status: "error",
    error: { _tag: "Transient" },
  });
  expect(calls).toEqual(["/v26.0/me", "/refresh_access_token"]);
  expect(await credentials.current()).toMatchObject({ status: "ok", value: bootstrapToken });
});
