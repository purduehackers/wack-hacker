/** @fileoverview Separate the preview share credential, session cookie and workshop bearer. */
import { expect, mock, test } from "bun:test";

import { Result } from "better-result";

import { devverId, wackHackerId } from "../../shared/core/discord/constants.ts";
import { configuredBadges } from "./delivery.ts";
import { previewOrigin, previewTransport } from "./preview.ts";
import { createBadgeClient } from "./service.ts";

const channelId = "1463772489380401310";
const share = "test-share-credential-that-is-not-a-bearer";
const cookie = "_vercel_jwt=aaa.bbb.ccc";
const secret = "dedicated-workshop-test-secret-credential";
const context = {
  threadId: "1418162647005790343",
  userId: "1418162647005790344",
  messageId: "1418162647005790345",
};
const badge = {
  reviewId: "8f452753-5b62-4013-b95a-e072cfaaba5e",
  version: 2,
  threadId: context.threadId,
  sourceMessageId: context.messageId,
  userId: context.userId,
};

function challenge(status: number, location: string, ...values: string[]) {
  const headers = new Headers({ location });
  for (const value of values) headers.append("Set-Cookie", value + "; Secure; HttpOnly; Path=/");
  return new Response("", { status, headers });
}

test("only the configured workshop alias and channel can use the preview credential", () => {
  const env = {
    BADGES_API_SECRET: secret,
    BADGES_URL: previewOrigin,
    BADGES_CHANNEL_ID: channelId,
    DISCORD_BOT_CLIENT_ID: devverId,
    BADGES_VERCEL_BYPASS: share,
  };
  const redis = { eval: async () => 1 };
  expect(configuredBadges(redis, [channelId], env).enabled).toBe(true);
  for (const changes of [
    { BADGES_URL: "https://badges.purduehackers.com" },
    { BADGES_URL: previewOrigin + ".example.org" },
    { BADGES_CHANNEL_ID: context.threadId },

    { BADGES_API_SECRET: share },
    { DISCORD_BOT_TOKEN: share },
  ])
    expect(
      configuredBadges(redis, [channelId, context.threadId], { ...env, ...changes }).enabled,
    ).toBe(false);
});

test("Devver stays isolated even when Vercel needs no bypass", () => {
  const redis = { eval: async () => 1 };
  const pilot = {
    BADGES_API_SECRET: secret,
    BADGES_URL: previewOrigin,
    BADGES_CHANNEL_ID: channelId,
    DISCORD_BOT_CLIENT_ID: devverId,
  };
  const production = {
    ...pilot,
    DISCORD_BOT_CLIENT_ID: wackHackerId,
    BADGES_URL: "https://badges.purduehackers.com",
    BADGES_CHANNEL_ID: "1418162647005790342",
  };
  const parents = [channelId, production.BADGES_CHANNEL_ID];
  expect(configuredBadges(redis, parents, pilot).enabled).toBe(true);
  expect(configuredBadges(redis, parents, production).enabled).toBe(true);
  expect(
    configuredBadges(redis, parents, { ...pilot, DISCORD_BOT_CLIENT_ID: wackHackerId }).enabled,
  ).toBe(true);
  expect(
    configuredBadges(redis, parents, { ...production, DISCORD_BOT_CLIENT_ID: devverId }).enabled,
  ).toBe(true);
  for (const field of ["BADGES_URL", "BADGES_CHANNEL_ID"] as const) {
    expect(configuredBadges(redis, parents, { ...pilot, [field]: production[field] }).enabled).toBe(
      false,
    );
    expect(configuredBadges(redis, parents, { ...production, [field]: pilot[field] }).enabled).toBe(
      false,
    );
  }
  expect(
    configuredBadges(redis, parents, { ...production, BADGES_VERCEL_BYPASS: share }).enabled,
  ).toBe(false);
  expect(
    configuredBadges(redis, parents, { ...pilot, BADGES_URL: previewOrigin + ".example" }).enabled,
  ).toBe(false);
});

test("the share link reaches only the challenge and only its session reaches workshop access", async () => {
  const link = previewOrigin + "/admin#claim=" + "z".repeat(43);
  const send = mock(async (_url: URL, init: RequestInit) =>
    init.method === "GET"
      ? challenge(307, "/badges/ready", "tracker=ignored", cookie)
      : Response.json({ workshopUrl: link }),
  );
  const api = createBadgeClient(previewOrigin, secret, channelId, previewTransport(share, send));
  const response = await api.access({ ...badge, actorId: context.userId, canPublish: false });
  expect(response).toEqual(Result.ok(link));
  expect(send).toHaveBeenCalledTimes(2);
  const [first, second] = send.mock.calls;
  expect(first?.[0].href).toBe(previewOrigin + "/badges/ready?_vercel_share=" + share);
  expect(first?.[1]).toEqual({
    method: "GET",
    redirect: "manual",
    signal: expect.any(AbortSignal),
  });
  expect(second?.[0].href).toBe(previewOrigin + "/badges/access");
  expect(second?.[1]).toMatchObject({
    method: "POST",
    redirect: "error",
    signal: expect.any(AbortSignal),
  });
  const headers = new Headers(second?.[1].headers);
  expect(headers.get("authorization")).toBe("Bearer " + secret);
  expect(headers.get("cookie")).toBe(cookie);
  expect([...headers.values()].join()).not.toContain(share);
  expect(second?.[1].body).not.toContain(share);
});

test("an unverified challenge cannot trigger a workshop request", async () => {
  for (const reply of [
    challenge(200, "/", cookie),
    challenge(307, "", cookie),
    challenge(307, "https://other.example", cookie),
    challenge(307, "//other.example", cookie),
    challenge(307, "/", cookie, cookie),
    challenge(307, "/", "_vercel_jwt=bad parameter"),
    challenge(307, "/", "_vercel_jwt=" + share),
    challenge(307, "/", "other=value"),
    Response.error(),
  ]) {
    const request = mock(async () => reply);
    const api = createBadgeClient(
      previewOrigin,
      secret,
      channelId,
      previewTransport(share, request),
    );
    const response = await api.status(context);
    expect(Result.isError(response)).toBe(true);
    expect(JSON.stringify(response)).not.toContain(share);
    expect(request).toHaveBeenCalledTimes(1);
  }
});

test("other origins never see the preview credentials", async () => {
  const request = mock(async () => Response.error());
  const api = createBadgeClient(
    "https://badges.example",
    secret,
    channelId,
    previewTransport(share, request),
  );
  expect(Result.isError(await api.status(context))).toBe(true);
  expect(request).not.toHaveBeenCalled();
});
