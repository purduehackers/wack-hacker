/** @fileoverview Badge delivery must never modify another review or another bot reply in the same thread. */

import { expect, mock, test } from "bun:test";

import type { RequestData } from "@discordjs/rest";
import { Result } from "better-result";
import { ButtonStyle, ComponentType, RESTJSONErrorCodes, Routes } from "discord-api-types/v10";
import { DiscordAPIError } from "discord.js";

import { devverId } from "../../shared/core/discord/constants.ts";
import { Transient, UpstreamError } from "../../shared/core/errors.ts";
import { builder, validArtwork } from "../commands/badge.ts";
import { closeRedis, getRedis } from "../core/redis/loopback.ts";
import {
  PENDING,
  badgeIntegration,
  configuredBadges,
  pollBadges,
  refreshBadge,
  trackBadge,
  type BadgeIntegration,
  type BadgeReceipt,
} from "./delivery.ts";
import { previewChannel, previewOrigin } from "./preview.ts";
import { createBadgeClient, type BadgeStatus } from "./service.ts";

const channelId = "1418162647005790342";
const botId = "1418162647005790347";
const record = {
  threadId: "1418162647005790343",
  userId: "1418162647005790344",
  messageId: "1418162647005790345",
  replyId: "1418162647005790346",
  startedAt: Date.now(),
} satisfies BadgeReceipt;
const draft = {
  threadId: record.threadId,
  userId: record.userId,
  sourceMessageId: record.messageId,
  reviewId: "d831fb15-680c-47d9-a1a4-8de16b8f02a0",
  version: 7,
  step: "draft",
} satisfies BadgeStatus;
const done = {
  ...draft,
  version: 8,
  step: "done",
  published: "https://phack.rs/badge-7-9",
} satisfies BadgeStatus;
const draftCard = {
  content: "",
  embeds: [
    {
      description: "Your badge artwork is ready for review.",
      footer: { text: draft.reviewId + " · v7" },
    },
  ],
  components: [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: ButtonStyle.Primary,
          custom_id: `badge:draft:${draft.reviewId}:7`,
          label: "Review my artwork",
        },
      ],
    },
  ],
};
const message = {
  author: { id: botId },
  id: record.replyId,
  channel_id: record.threadId,
  interaction_metadata: { id: record.messageId, user: { id: record.userId } },
  content: PENDING,
  embeds: [],
  components: [],
};

function fixture(status: BadgeStatus = draft) {
  const rest = {
    get: mock(async (_route: string): Promise<unknown> => message),
    patch: mock(async (_route: string, _options?: RequestData) => ({})),
  };
  const redis = {
    eval: mock(
      async (_script: string, _keys: string[], _params: (string | number)[]): Promise<unknown> => 1,
    ),
  };
  const submit = mock(async () => Result.ok());
  const access = mock(async () => Result.ok("https://badges.example.com/admin#claim=private"));
  const integration: BadgeIntegration = {
    channelId,
    redis,
    api: {
      access,
      submit,
      status: async () => Result.ok(status),
    },
  };
  return { rest, redis, integration, submit, access };
}

test("command handling and status updates require a usable workshop connection", () => {
  const { redis } = fixture();
  const configured = {
    redis,
    badgesUrl: "https://badges.example.com",
    badgesSecret: "a".repeat(32),
  };
  expect(badgeIntegration({ redis }).enabled).toBe(false);
  for (const invalid of [
    { badgesUrl: undefined },
    { badgesUrl: "http://badges.example.com" },
    { badgesSecret: undefined },
    { badgesSecret: "too-short" },
    { badgesSecret: " ".repeat(32) },
    { badgesChannelId: "wrong-channel" },
  ])
    expect(badgeIntegration({ ...configured, ...invalid }).enabled).toBe(false);
  expect(badgeIntegration(configured)).toMatchObject({ enabled: true, channelId });
  expect(badgeIntegration({ ...configured, badgesChannelId: botId })).toMatchObject({
    enabled: true,
    channelId: botId,
  });
  expect(builder.toJSON()).toMatchObject({
    name: "badge",
    options: [
      { name: "badge", required: true },
      { name: "stamp", required: false },
    ],
  });
});

test("only a dedicated credential and a matching approved channel enable the workshop", () => {
  const { redis } = fixture();
  const dedicated = "dedicated-service-secret-used-only-in-tests";
  const config = { BADGES_URL: "https://badges.example.com", BADGES_API_SECRET: dedicated };
  expect(configuredBadges(redis, [channelId], config)).toMatchObject({ enabled: true, channelId });
  for (const field of ["BOT_INGRESS_SECRET", "AGENT_INGRESS_SECRET", "DISCORD_BOT_TOKEN"]) {
    expect(configuredBadges(redis, [channelId], { ...config, [field]: dedicated }).enabled).toBe(
      false,
    );
  }
  expect(configuredBadges(redis, [], config).enabled).toBe(false);
  expect(configuredBadges(redis, [botId], config).enabled).toBe(false);
  expect(configuredBadges(redis, [botId], { ...config, BADGES_CHANNEL_ID: botId })).toMatchObject({
    enabled: true,
    channelId: botId,
  });
  for (const url of [
    "https://staff@badges.example.org",
    config.BADGES_URL + "/..",
    config.BADGES_URL + "?token",
    config.BADGES_URL + "#fragment",
  ]) {
    expect(configuredBadges(redis, [channelId], { ...config, BADGES_URL: url }).enabled).toBe(
      false,
    );
  }
});

test("a gateway that lost its lease cannot claim a badge or replace a reply after slow I/O", async () => {
  const { redis, rest, integration } = fixture(done);
  expect(Result.isError(await pollBadges(integration, rest, botId, async () => false))).toBe(true);
  expect(redis.eval).not.toHaveBeenCalled();
  const renew = mock(async () => false);
  renew.mockResolvedValueOnce(true);
  await refreshBadge(integration, rest, botId, record, renew);
  expect(rest.get).toHaveBeenCalledTimes(1);
  expect(rest.patch).not.toHaveBeenCalled();
  expect(redis.eval).not.toHaveBeenCalled();
});

test("intake accepts only bounded Discord SVG attachments", () => {
  const file = {
    name: "art.svg",
    size: 1024,
    url: `https://cdn.discordapp.com/ephemeral-attachments/${record.threadId}/${record.replyId}/art.svg?signature=test`,
  };
  expect(validArtwork(file)).toBe(true);
  for (const change of [
    { name: "photo.png" },
    { name: "X/abc.svg" },
    { size: 0 },
    { size: 2 * 1024 * 1024 + 1 },
    { url: file.url.replace("cdn.discordapp.com", "cdn.discordapp.com.example.com") },
    { url: file.url.replace("https:", "http:") },
    { url: file.url.replace("ephemeral-attachments", "avatars") },
  ])
    expect(validArtwork({ ...file, ...change })).toBe(false);
});

test("restart reconciles the original reply without resending the artwork or replacing a neighboring card", async () => {
  const { integration, rest, redis, submit, access } = fixture();
  expect(await trackBadge(integration, record)).toEqual(Result.ok(true));
  expect(redis.eval.mock.calls[0]?.[2]?.[1]).toEqual(JSON.stringify(record));
  redis.eval.mockResolvedValueOnce([record]);
  expect(await pollBadges({ ...integration }, rest, botId)).toEqual(Result.ok());
  expect(submit).not.toHaveBeenCalled();
  expect(access).not.toHaveBeenCalled();
  const route = Routes.channelMessage(record.threadId, record.replyId);
  expect(rest.get.mock.calls.map(([path]) => path)).toEqual([route]);
  expect(rest.patch.mock.calls.map(([path]) => path)).toEqual([route]);
  const body = rest.patch.mock.calls[0]?.[1]?.body;
  expect(body).toMatchObject({
    ...draftCard,
    allowed_mentions: { parse: [] },
  });
  expect(JSON.stringify(body)).not.toContain("https://");
});

test.each([
  { author: { id: record.userId } },
  { channel_id: channelId },
  { id: record.userId },
  { interaction_metadata: { id: record.messageId, user: { id: botId } } },
  { interaction_metadata: { id: record.replyId, user: { id: record.userId } } },
  { content: "unrelated reply" },
  { embeds: [{ footer: { text: "another-review · v1" } }] },
  { embeds: [{ footer: { text: draft.reviewId + " · v8" } }] },
])("status cannot overwrite unrelated or newer messages %j", async (change) => {
  const { integration, rest } = fixture();
  rest.get.mockResolvedValueOnce({ ...message, ...change });
  await refreshBadge(integration, rest, botId, record);
  expect(rest.patch).not.toHaveBeenCalled();
});

for (const { source, components, fragment } of [
  { source: "legacy draft", components: [], fragment: `draft=${draft.reviewId}:7` },
  {
    source: "card with a current button",
    components: draftCard.components,
    fragment: "claim=private",
  },
]) {
  test(`a public link on a ${source} is removed once at the same revision`, async () => {
    const { integration, rest, access } = fixture();
    rest.get.mockResolvedValueOnce({
      ...message,
      content: "",
      components,
      embeds: [
        {
          description: `[Review](https://badges.example.com/admin#${fragment})`,
          footer: { text: draft.reviewId + " · v7" },
        },
      ],
    });
    expect(await refreshBadge(integration, rest, botId, record)).toEqual(Result.ok());
    const body = rest.patch.mock.calls[0]?.[1]?.body;
    expect(body).toMatchObject(draftCard);
    expect(JSON.stringify(body)).not.toContain("https://");
    rest.get.mockResolvedValueOnce(Object.assign({ ...message }, body));
    expect(await refreshBadge(integration, rest, botId, record)).toEqual(Result.ok());
    expect(rest.patch).toHaveBeenCalledTimes(1);
    expect(access).not.toHaveBeenCalled();
  });
}

test("a current card cannot preserve a plaintext workshop link", async () => {
  const { integration, rest } = fixture();
  rest.get.mockResolvedValueOnce({
    ...message,
    ...draftCard,
    content: "https://badges.example.com/admin#claim=private",
  });
  expect(await refreshBadge(integration, rest, botId, record)).toEqual(Result.ok());
  expect(rest.patch.mock.calls[0]?.[1]?.body).toMatchObject(draftCard);
});

test.each(["confirmed", "publishing", "error"] as const)(
  "%s replaces the draft button with a handoff button without requesting a private link",
  async (step) => {
    const { integration, rest, access } = fixture({ ...draft, step, version: 8 });
    rest.get.mockResolvedValueOnce({ ...message, ...draftCard });
    expect(await refreshBadge(integration, rest, botId, record)).toEqual(Result.ok());
    const body = rest.patch.mock.calls[0]?.[1]?.body;
    expect(body).toMatchObject({
      embeds: [{ footer: { text: draft.reviewId + " · v8" } }],
      components: [
        {
          components: [
            {
              type: ComponentType.Button,
              style: ButtonStyle.Primary,
              custom_id: `badge:handoff:${draft.reviewId}:8`,
              label: "Open for production",
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(body)).not.toContain("https://");
    expect(access).not.toHaveBeenCalled();
  },
);

test("a later source in this thread retires the old receipt without touching Discord", async () => {
  const { integration, rest, redis } = fixture({ ...draft, sourceMessageId: botId });
  expect(await refreshBadge(integration, rest, botId, record)).toEqual(Result.ok());
  expect(rest.get).not.toHaveBeenCalled();
  expect(redis.eval.mock.calls[0]?.[0]).toContain("ZREM");
});

test("a failed status read or Discord write leaves the job intact", async () => {
  const { integration, rest, redis } = fixture();
  const transient = {
    ...integration,
    api: {
      ...integration.api,
      status: async () => Result.err(new Transient({ operation: "status", detail: "timeout" })),
    },
  };
  expect(Result.isError(await refreshBadge(transient, rest, botId, record))).toBe(true);
  rest.patch.mockRejectedValueOnce(new Error("timeout"));
  expect(Result.isError(await refreshBadge(integration, rest, botId, record))).toBe(true);
  expect(redis.eval).not.toHaveBeenCalled();
});

function missingReview(integration: BadgeIntegration) {
  return {
    ...integration,
    api: {
      ...integration.api,
      status: async () =>
        Result.err(new UpstreamError({ service: "Badges", status: 404, detail: "missing" })),
    },
  };
}

test("an unconfirmed upload gets a grace period and a clear outcome", async () => {
  const { integration, rest, redis } = fixture();
  const missing = missingReview(integration);
  await refreshBadge(missing, rest, botId, record);
  expect(rest.patch).not.toHaveBeenCalled();
  await refreshBadge(missing, rest, botId, { ...record, startedAt: Date.now() - 360_000 });
  expect(rest.patch.mock.calls[0]?.[1]?.body).toMatchObject({
    content: expect.stringContaining("couldn't confirm"),
  });
  expect(redis.eval.mock.calls[0]?.[0]).toContain("ZREM");
});

test("a temporary 404 cannot abandon or overwrite an existing review", async () => {
  const { integration, rest, redis } = fixture();
  rest.get.mockResolvedValue({
    ...message,
    content: "",
    embeds: [{ footer: { text: draft.reviewId + " · v6" } }],
  });
  const missing = missingReview(integration);
  const earlier = { ...record, startedAt: Date.now() - 360_000 };
  expect(await refreshBadge(missing, rest, botId, earlier)).toEqual(Result.ok());
  expect(redis.eval).not.toHaveBeenCalled();
  expect(rest.patch).not.toHaveBeenCalled();
  expect(await refreshBadge(integration, rest, botId, earlier)).toEqual(Result.ok());
  expect(rest.patch).toHaveBeenCalledTimes(1);
});

test("a deleted Discord message retires only its own receipt without a replacement", async () => {
  const { integration, rest, redis } = fixture();
  const code = RESTJSONErrorCodes.UnknownMessage;
  rest.get.mockRejectedValueOnce(
    new DiscordAPIError(
      { code, message: "Unknown Message" },
      code,
      404,
      "GET",
      "https://discord.com/api/v10" + Routes.channelMessage(record.threadId, record.replyId),
      {},
    ),
  );
  expect(await refreshBadge(integration, rest, botId, record)).toEqual(Result.ok());
  expect(rest.patch).not.toHaveBeenCalled();
  expect(redis.eval).toHaveBeenCalledTimes(1);
  expect(redis.eval.mock.calls[0]).toEqual([
    expect.stringContaining("ZREM"),
    ["badges:replies:v1:" + channelId],
    [JSON.stringify(record)],
  ]);
});

test("expired receipts stop polling without any workshop or Discord request", async () => {
  const { integration, rest, redis } = fixture();
  const status = mock(async () => Result.ok(draft));
  const expired = { ...record, startedAt: Date.now() - 31 * 86_400_000 };
  const badges = { ...integration, api: { ...integration.api, status } };
  expect(await refreshBadge(badges, rest, botId, expired)).toEqual(Result.ok());
  expect(status).not.toHaveBeenCalled();
  expect(rest.get).not.toHaveBeenCalled();
  expect(rest.patch).not.toHaveBeenCalled();
  expect(redis.eval.mock.calls[0]?.[0]).toContain("ZREM");
});

test("publication clears the control on the same review and shares only the badge link", async () => {
  const { integration, rest, redis, access } = fixture(done);
  rest.get.mockResolvedValueOnce({
    ...message,
    content: "",
    embeds: [{ footer: { text: draft.reviewId + " · v7" } }],
    components: [{ components: [{ custom_id: `badge:handoff:${draft.reviewId}:7` }] }],
  });
  await refreshBadge(integration, rest, botId, record);
  const body = rest.patch.mock.calls[0]?.[1]?.body;
  expect(body).toMatchObject({
    embeds: [
      { description: `Your badge is published. [Open the cutting files](${done.published})` },
    ],
    components: [],
  });
  expect(JSON.stringify(body)).not.toContain("/admin");
  expect(access).not.toHaveBeenCalled();
  expect(redis.eval.mock.calls[0]?.[0]).toContain("ZREM");
});

test("Devver replaces its handoff with a private archive and retires only after the edit", async () => {
  const { integration, rest, redis } = fixture();
  const published = `${previewOrigin}/api/admin/archive/8f452753-5b62-5013-b95a-e072cfaaba5e/${"a".repeat(64)}`;
  const api = createBadgeClient(previewOrigin, "z".repeat(32), previewChannel, async () =>
    Response.json({
      ...done,
      isDesigner: true,
      published,
      workshopUrl: previewOrigin + "/admin#claim=private",
    }),
  );
  const badges = { ...integration, channelId: previewChannel, api };
  rest.get.mockResolvedValue({ ...message, ...draftCard, author: { id: devverId } });
  rest.patch.mockRejectedValueOnce(new Error("lost acknowledgment"));
  expect(Result.isError(await refreshBadge(badges, rest, devverId, record))).toBe(true);
  expect(redis.eval).not.toHaveBeenCalled();
  expect(await refreshBadge(badges, rest, devverId, record)).toEqual(Result.ok());
  const body = rest.patch.mock.calls[1]?.[1]?.body;
  expect(body).toMatchObject({
    embeds: [
      {
        description: `Your private badge preview is ready. [Open the private archive](${published})`,
      },
    ],
    components: [],
    allowed_mentions: { parse: [] },
  });
  expect(JSON.stringify(body)).not.toContain("#claim");
  expect(redis.eval.mock.calls[0]?.[0]).toContain("ZREM");
});

const localRedis = process.env["REDIS_TEST_URL"];
test.skipIf(!localRedis)(
  "Redis recovers duplicate deliveries after restart and one worker edits the final reply",
  async () => {
    if (!localRedis) return;
    const { integration, rest } = fixture(done);
    const id = crypto.randomUUID();
    const key = `badges:replies:v1:${id}`;
    const item = { ...record, startedAt: Date.now() - 180_000 };
    const initial = { ...integration, channelId: id, redis: getRedis({ url: localRedis }) };
    try {
      expect(await trackBadge(initial, item)).toEqual(Result.ok(true));
      expect(await trackBadge(initial, item)).toEqual(Result.ok(false));
      closeRedis();
      const restored = { ...initial, redis: getRedis({ url: localRedis }) };
      const results = await Promise.all([
        pollBadges(restored, rest, botId),
        pollBadges(restored, rest, botId),
      ]);
      expect(results).toEqual([Result.ok(), Result.ok()]);
      expect(rest.patch).toHaveBeenCalledTimes(1);
      expect(await restored.redis.exists(key)).toBe(0);
    } finally {
      await getRedis({ url: localRedis }).del(key);
      closeRedis();
    }
  },
);
