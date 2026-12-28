import { expect, mock, test } from "bun:test";

import { BOT_ACTIVE_GENERATION_KEY } from "@repo/shared/bot/generation";
import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";

import { resolveBotBaseUrl } from "./endpoint.ts";

const fallback = "https://static.example.org/";
const active = {
  version: 1,
  generation: 2,
  sandboxName: "wack-bot-test",
  commandId: "cmd-2",
  image: `vcr.vercel.com/test@sha256:${"a".repeat(64)}`,
  healthUrl: "https://active.example.org/health",
  activatedAt: "2026-01-01T00:00:00Z",
  expiresAt: "2099-12-31T00:00:00Z",
};

function resolveFrom(record: unknown) {
  return resolveBotBaseUrl(
    {
      get: (key) => {
        expect(key).toBe(BOT_ACTIVE_GENERATION_KEY);
        return Promise.resolve(record);
      },
    },
    fallback,
  );
}

test("only a missing active record selects the static bot", async () => {
  expect(await resolveFrom(wireNull)).toEqual(Result.ok(fallback));
  expect(await resolveFrom(undefined)).toEqual(Result.ok(fallback));
});

test("a Redis failure stops routing", async () => {
  const get = mock(async () => undefined).mockRejectedValue(new Error("Redis unavailable"));
  expect(await resolveBotBaseUrl({ get }, fallback)).toMatchObject({
    status: "error",
    error: { _tag: "BotSupervisorCoordinationFailed", operation: "read-active" },
  });
});

test("rolling deployments accept raw Redis JSON and records with extra fields", async () => {
  const expected = Result.ok("https://active.example.org/");
  expect(await resolveFrom(JSON.stringify(active))).toEqual(expected);
  expect(await resolveFrom({ ...active, extra: true })).toEqual(expected);
});

test("reject expired or malformed records instead of routing to a stale endpoint", async () => {
  for (const record of [
    "{",
    { ...active, expiresAt: "2026-01-02T00:00:00Z" },
    { ...active, healthUrl: "invalid" },
    { ...active, healthUrl: "http://active.example.org/health" },
    { ...active, healthUrl: "https://active.example.org/health?debug=true" },
    { ...active, healthUrl: "https://user@active.example.org/health" },
  ]) {
    expect(await resolveFrom(record)).toMatchObject({
      status: "error",
      error: { _tag: "InvalidBotActiveGeneration" },
    });
  }
});
