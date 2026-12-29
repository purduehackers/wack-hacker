/** @fileoverview Exercise /badge through Redis with Discord and workshop traffic kept in process. */

import { expect, mock, test } from "bun:test";

import type { RequestData } from "@discordjs/rest";
import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { MessageFlags } from "discord.js";
import { z } from "zod";

import { DISCORD_GUILD_ID as guildId } from "../../shared/core/discord/index.ts";
import { jsonCodec, wireNull } from "../../shared/core/json.ts";
import { closeRedis, getRedis } from "../../tests/community/redis.ts";
import { badgeCommand } from "../commands/badge.ts";
import { PENDING, pollBadges } from "./delivery.ts";
import { createBadgeClient } from "./service.ts";

const origin = "https://badges.example.com";
const secret = "test-workshop-bearer-never-stored-in-redis";
const reviewId = "8f452753-5b62-4013-b95a-e072cfaaba5e";
const threadId = "1418162647005790343";
const userId = "1418162647005790344";
const messageId = "1418162647005790345";
const replyId = "1418162647005790348";
const botId = "1418162647005790349";
const published = "https://phack.rs/badge-7-9";
const route = Routes.channelMessage(threadId, replyId);

function discord(channelId: string) {
  const user = { id: userId, username: "designer", bot: false };
  const post = {
    id: replyId,
    channel_id: threadId,
    author: { id: botId },
    interaction_metadata: { id: messageId, user },
    content: PENDING,
    embeds: [],
    components: [],
  };
  const rest = {
    get: mock(async (_path: string) => post),
    patch: mock(async (_path: string, options?: RequestData) => Object.assign(post, options?.body)),
  };
  const interaction = {
    id: messageId,
    token: "private-interaction-token",
    createdTimestamp: Date.now() - 180_000,
    user,
    member: { user },
    guildId,
    channelId: threadId,
    channel: { isThread: () => true, parentId: channelId, id: threadId, guildId },
    client: { user: { id: botId }, rest },
    reply: mock(async () => ({ resource: { message: { id: replyId } } })),
    fetchReply: mock(async () => ({ id: replyId })),
    editReply: mock(async () => ({})),
    options: {
      getAttachment: mock((name: string, _required?: boolean) => ({
        name: `${name}.svg`,
        url: `https://cdn.discordapp.com/attachments/${threadId}/1418162647005790346/${name}.svg?signature=private`,
        size: 128,
      })),
    },
  };
  return { interaction, rest, post };
}

test("only the invoking member in the configured guild and badge thread can submit", async () => {
  const channelId = "1418162647005790342";
  const { interaction, rest } = discord(channelId);
  const { channel, user } = interaction;
  const redis = { eval: mock(async () => 1) };
  const request = mock(async () => Response.error());
  const command = badgeCommand({
    channelId,
    redis,
    api: createBadgeClient(origin, secret, channelId, request),
  });
  for (const change of [
    { guildId: wireNull },
    { guildId: botId },
    { member: wireNull },
    { member: { user: { id: botId } } },
    { user: { ...user, bot: true } },
    { channel: wireNull },
    { channel: { ...channel, isThread: () => false } },
    { channel: { ...channel, guildId: botId } },
    { channel: { ...channel, id: botId } },
    { channel: { ...channel, parentId: botId } },
  ]) {
    expect(await command.execute({ ...interaction, ...change })).toEqual(Result.ok());
    expect(interaction.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
  }
  expect(interaction.options.getAttachment).not.toHaveBeenCalled();
  expect(redis.eval).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(rest.get).not.toHaveBeenCalled();
  expect(rest.patch).not.toHaveBeenCalled();
});

test.each([
  { status: 401, reason: "unavailable" },
  { status: 404, reason: "unavailable" },
  { status: 409, reason: "declined" },
])("a definitive workshop response retires the pending receipt %j", async ({ status, reason }) => {
  const channelId = "1418162647005790342";
  const { interaction, rest } = discord(channelId);
  const redis = {
    eval: mock(async (_script: string, _keys: string[], _args: (string | number)[]) => 1),
  };
  const request = mock(async () => Response.json({ error: "private" }, { status }));
  const command = badgeCommand({
    channelId,
    redis,
    api: createBadgeClient(origin, secret, channelId, request),
  });
  expect(await command.execute(interaction)).toEqual(Result.ok());
  expect(interaction.editReply).toHaveBeenCalledWith(expect.stringContaining(reason));
  expect(request).toHaveBeenCalledTimes(1);
  expect(rest.patch).not.toHaveBeenCalled();
  expect(redis.eval).toHaveBeenCalledTimes(2);
  const [save, retire] = redis.eval.mock.calls;
  expect(save?.[0]).toContain("ZADD");
  expect(retire?.[0]).toContain("ZREM");
  expect(retire?.[1]).toEqual(save?.[1]);
  expect(retire?.[2]).toEqual(save?.[2].slice(1));
});

test("without a durable receipt the command cannot send any artwork", async () => {
  const channelId = "1418162647005790342";
  const { interaction } = discord(channelId);
  const redis = { eval: mock(async () => 1).mockRejectedValue(new Error("offline")) };
  const request = mock(async () => Response.error());
  const command = badgeCommand({
    channelId,
    redis,
    api: createBadgeClient(origin, secret, channelId, request),
  });
  const result = await command.execute({
    ...interaction,
    reply: async () => ({ resource: wireNull }),
  });
  expect(Result.isError(result)).toBe(true);
  expect(interaction.fetchReply).toHaveBeenCalledTimes(1);
  expect(interaction.editReply).toHaveBeenCalledWith(expect.stringContaining("haven't been sent"));
  expect(request).not.toHaveBeenCalled();
});

test("a workshop outage leaves the original receipt pending without asking for a duplicate", async () => {
  const channelId = "1418162647005790342";
  const { interaction, rest } = discord(channelId);
  const redis = { eval: mock(async () => 1) };
  const request = mock(async (_url: URL) => Response.json({}, { status: 503 }));
  const command = badgeCommand({
    channelId,
    redis,
    api: createBadgeClient(origin, secret, channelId, request),
  });
  expect(await command.execute(interaction)).toEqual(Result.ok());
  expect(interaction.reply).toHaveBeenCalledWith({ content: PENDING, withResponse: true });
  expect(interaction.editReply).not.toHaveBeenCalled();
  expect(redis.eval).toHaveBeenCalledTimes(1);
  expect(rest.patch).not.toHaveBeenCalled();
  expect(request.mock.calls.map(([url]) => url.pathname)).toEqual([
    "/badges/submit",
    "/badges/status",
  ]);
});

const submission = jsonCodec(z.looseObject({ messageId: z.string() }));
interface WorkshopState {
  published: boolean;
  queuedAtSubmit?: unknown;
  submitted?: z.output<typeof submission> | undefined;
}

function workshop(readQueue: () => Promise<unknown>, loseResponse: boolean) {
  const acknowledge = mock(async () => Response.json({ handled: true }));
  if (loseResponse) acknowledge.mockRejectedValue(new Error("timeout"));
  const state: WorkshopState = { published: false };
  const request = mock(async (url: URL, options: RequestInit) => {
    if (url.pathname === "/badges/submit") {
      state.queuedAtSubmit = await readQueue();
      state.submitted = submission.safeParse(options.body).data;
      return acknowledge();
    }
    if (!state.submitted || url.pathname !== "/badges/status")
      return Response.json({}, { status: 404 });
    return Response.json({
      threadId,
      userId,
      sourceMessageId: state.submitted.messageId,
      reviewId,
      isDesigner: true,
      version: state.published ? 2 : 1,
      step: state.published ? "done" : "draft",
      published: state.published ? published : undefined,
    });
  });
  return { state, request };
}

const localRedis = process.env["REDIS_TEST_URL"];
for (const response of ["acknowledged", "lost after persistence"]) {
  test.skipIf(!localRedis)(
    `/badge submits once, then resumes the same reply after restart (response ${response})`,
    async () => {
      if (!localRedis) return;
      const channelId = `${Date.now()}${String(process.pid).padStart(5, "0")}`;
      const key = `badges:replies:v1:${channelId}`;
      const redis = getRedis({ url: localRedis });
      const { interaction, rest, post } = discord(channelId);
      const receipt = {
        threadId,
        userId,
        messageId,
        replyId,
        startedAt: interaction.createdTimestamp,
      };
      const readQueue = () => redis.eval('return redis.call("ZRANGE", KEYS[1], 0, -1)', [key], []);
      const { state, request } = workshop(readQueue, response === "lost after persistence");
      const connect = () => ({
        redis: getRedis({ url: localRedis }),
        channelId,
        api: createBadgeClient(origin, secret, channelId, request),
      });
      expect(await redis.exists(key)).toBe(0);
      try {
        const command = badgeCommand(connect());
        expect(await command.execute(interaction)).toEqual(Result.ok());
        expect(interaction.reply).toHaveBeenCalledWith({ content: PENDING, withResponse: true });
        expect(state.queuedAtSubmit).toEqual([receipt]);
        expect(interaction.options.getAttachment.mock.calls).toEqual([["badge", true], ["stamp"]]);
        expect(state.submitted).toMatchObject({
          messageId,
          principal: { userId, canManufacture: false },
          attachments: [{ filename: "badge.svg" }, { filename: "stamp.svg" }],
        });
        expect(await command.execute(interaction)).toEqual(Result.ok());
        expect(request.mock.calls.map(([url]) => url.pathname)).toEqual([
          "/badges/submit",
          "/badges/status",
        ]);
        const queued = await readQueue();
        expect(queued).toEqual([receipt]);
        for (const sensitive of [secret, "signature", interaction.token, origin])
          expect(JSON.stringify(queued)).not.toContain(sensitive);
        expect(rest.patch).toHaveBeenCalledTimes(1);
        expect(post).toMatchObject({
          embeds: [
            {
              description: "Your badge artwork is ready for review.",
              footer: { text: `${reviewId} · v1` },
            },
          ],
          components: [{ components: [{ custom_id: `badge:draft:${reviewId}:1` }] }],
        });

        closeRedis();
        state.published = true;
        const restored = connect();
        const results = await Promise.all([
          pollBadges(restored, rest, botId),
          pollBadges(restored, rest, botId),
        ]);
        expect(results).toEqual([Result.ok(), Result.ok()]);
        expect(request).toHaveBeenCalledTimes(3);
        expect(request.mock.calls[2]?.[0].pathname).toBe("/badges/status");
        expect(request.mock.calls[2]?.[1].body).toBe(
          JSON.stringify({ threadId, userId, messageId }),
        );
        expect(rest.get.mock.calls.map(([path]) => path)).toEqual([route, route]);
        expect(rest.patch.mock.calls.map(([path]) => path)).toEqual([route, route]);
        expect(post).toMatchObject({
          embeds: [
            {
              description: `Your badge is published. [Open the cutting files](${published})`,
              footer: { text: `${reviewId} · v2` },
            },
          ],
          components: [],
        });
        const edits = JSON.stringify(rest.patch.mock.calls);
        for (const sensitive of [origin, "#claim=", secret, interaction.token])
          expect(edits).not.toContain(sensitive);
        expect(interaction.editReply).not.toHaveBeenCalled();
        expect(await restored.redis.exists(key)).toBe(0);
      } finally {
        await getRedis({ url: localRedis }).del(key);
        closeRedis();
      }
    },
  );
}
