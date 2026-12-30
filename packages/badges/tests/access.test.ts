/** @fileoverview Private workshop grants must match the live Discord actor and original review. */

import { expect, mock, spyOn, test } from "bun:test";

import { badgeControls, openBadgeWorkshop, type BadgeButton } from "@wack/badges/access.ts";
import { createBadgeClient } from "@wack/badges/service.ts";
import { DISCORD_GUILD_ID as guildId, DISCORD_IDS } from "@wack/discord/index.ts";
import { wireNull } from "@wack/io/json.ts";
import { InteractionType, Routes } from "discord-api-types/v10";
import { MessageFlags } from "discord.js";
import type { InteractionEditReplyOptions } from "discord.js";

const channelId = "1418162647005790342";
const botId = "1418162647005790347";
const actorId = "1418162647005790348";
const origin = "https://badges.example.com";
const claim = origin + "/admin#claim=" + "a".repeat(43);
const secret = "dedicated-service-secret-used-only-in-tests";
const badger = DISCORD_IDS.roles.BADGER;
const review = {
  threadId: "1418162647005790343",
  userId: "1418162647005790344",
  sourceMessageId: "1418162647005790345",
  reviewId: "d831fb15-680c-47d9-a1a4-8de16b8f02a0",
  version: 7,
};

function fixture(action: "draft" | "handoff" = "draft", clicker = review.userId) {
  const user = { id: clicker, bot: false };
  const get = mock(async (_route: string): Promise<unknown> => ({ user, roles: [] }));
  const source = {
    id: review.sourceMessageId,
    user: { id: review.userId },
    type: InteractionType.ApplicationCommand,
    originalResponseMessageId: wireNull,
  };
  const message = {
    author: { id: botId },
    channelId: review.threadId,
    interactionMetadata: source,
    embeds: [{ footer: { text: review.reviewId + " · v7" } }],
  };
  const button = {
    customId: `badge:${action}:${review.reviewId}:7`,
    channelId: review.threadId,
    channel: { isThread: () => true, id: review.threadId, parentId: channelId, guildId },
    client: { user: { id: botId }, rest: { get } },
    guildId,
    user,
    member: { user, roles: [badger] },
    message,
    deferReply: mock(async () => ({})),
    editReply: mock(async (_body: InteractionEditReplyOptions) => ({})),
  };
  const request = mock(async (_url: URL, _options: RequestInit) =>
    Response.json({ workshopUrl: claim }),
  );
  const redis = { eval: mock(async () => 0) };
  const integration = {
    channelId,
    redis,
    api: createBadgeClient(origin, secret, channelId, request),
  };

  const click = (params: Partial<BadgeButton> = {}) =>
    openBadgeWorkshop({ ...button, ...params }, integration);
  return { click, button, source, message, request, get, redis, integration };
}

test("the writer rechecks its lease before issuing and disclosing a private claim", async () => {
  const { button, request, integration } = fixture();
  const renew = mock(async () => false);
  renew.mockResolvedValueOnce(true);
  await openBadgeWorkshop(button, integration, renew);
  expect(request).not.toHaveBeenCalled();
  expect(button.editReply).not.toHaveBeenCalled();
  renew.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
  await openBadgeWorkshop(button, integration, renew);
  expect(request).toHaveBeenCalledTimes(1);
  expect(button.editReply).not.toHaveBeenCalled();
});

test("only the original designer gets the draft claim and the reply stays ephemeral", async () => {
  const { click, button, request, get, redis } = fixture();
  await click();
  expect(button.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  expect(request).toHaveBeenCalledTimes(1);
  const [url, options] = request.mock.calls[0] ?? [];
  expect(url?.href).toBe(origin + "/badges/access");
  expect(options?.method).toBe("POST");
  expect(options?.body).toContain(review.sourceMessageId);
  expect(options?.body).toContain('"canPublish":false');
  expect(button.editReply).toHaveBeenCalledWith({
    content: expect.stringContaining(claim),
    flags: MessageFlags.SuppressEmbeds,
    allowedMentions: { parse: [] },
  });
  expect(get).toHaveBeenCalledWith(Routes.guildMember(guildId, review.userId));
  expect(redis.eval).not.toHaveBeenCalled();
  expect(JSON.stringify(button.message)).not.toContain(claim);
  expect(JSON.stringify(badgeControls({ ...review, step: "draft" }))).not.toContain(origin);
});

test("a cached publisher role cannot open another member's draft", async () => {
  const { click, button, request, get } = fixture("draft", actorId);
  await click();
  expect(get).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(button.editReply.mock.calls[0]?.[0].content).not.toContain(origin);
});

test("rejects mismatched actors, threads, message metadata and stale button revisions", async () => {
  const { click, button, message, request, get, source } = fixture();
  for (const params of [
    { customId: "badge:handoff:legacy" },
    { customId: button.customId + ":other" },
    { customId: button.customId.replace(":7", ":07") },
    { customId: button.customId.replace(":7", ":8") },
    { guildId: actorId },
    { channel: { ...button.channel, parentId: actorId } },
    { member: wireNull },
    { user: { ...button.user, bot: true } },
    { message: { ...message, author: { id: actorId } } },
    { message: { ...message, channelId: actorId } },
    { message: { ...message, interactionMetadata: wireNull } },
    {
      message: {
        ...message,
        interactionMetadata: { ...source, originalResponseMessageId: actorId },
      },
    },
    {
      message: {
        ...message,
        interactionMetadata: { ...source, type: InteractionType.MessageComponent },
      },
    },
    { message: { ...message, embeds: [] } },
  ]) {
    await click(params);
    expect(button.deferReply).toHaveBeenLastCalledWith({ flags: MessageFlags.Ephemeral });
    expect(button.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("unavailable"),
      }),
    );
  }
  expect(request).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});

test.each([badger, DISCORD_IDS.roles.ORGANIZER])(
  "requires a current publishing role %s",
  async (role) => {
    const { click, button, request, get } = fixture("handoff", actorId);
    get.mockResolvedValueOnce({ user: { id: actorId }, roles: [role] });
    get.mockResolvedValueOnce({ user: { id: actorId }, roles: [role] });
    await click();
    expect(get).toHaveBeenCalledWith(Routes.guildMember(guildId, actorId));
    expect(request).toHaveBeenCalledTimes(1);
    const body = request.mock.calls[0]?.[1].body;
    expect(body).toContain('"canPublish":true');
    expect(body).toContain('"actorId":"' + actorId + '"');
    expect(body).toContain('"userId":"' + review.userId + '"');
    expect(button.editReply.mock.calls[0]?.[0].content).toContain(claim);
    await click();
    expect(get).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenCalledTimes(1);
    expect(button.editReply.mock.calls[1]?.[0].content).not.toContain(origin);
  },
);

test("a reviewer who loses the role during a request never receives the claim", async () => {
  const { click, button, request, get } = fixture("handoff", actorId);
  get.mockResolvedValueOnce({ user: { id: actorId }, roles: [badger] });
  await click();
  expect(request).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(2);
  expect(button.editReply.mock.calls[0]?.[0].content).toContain("unavailable");
  expect(JSON.stringify(button.editReply.mock.calls)).not.toContain(claim);
});

test("missing or unauthorized live membership cannot produce a handoff", async () => {
  const { click, button, request, get } = fixture("handoff", actorId);
  for (const response of [
    { roles: [badger] },
    { user: { id: actorId }, roles: [] },
    { user: { id: botId }, roles: [badger] },
    { user: { id: actorId, bot: true }, roles: [badger] },
    { user: { id: actorId }, roles: [badger], pending: true },
    { user: { id: actorId }, roles: [DISCORD_IDS.roles.ADMIN] },
  ]) {
    get.mockResolvedValueOnce(response);
    await click();
  }
  get.mockRejectedValueOnce(new Error("membership unavailable"));
  await click();
  expect(request).not.toHaveBeenCalled();
  expect(JSON.stringify(button.editReply.mock.calls)).not.toContain(origin);
});

test("a stale review returns a private failure without forwarding any service response", async () => {
  const { click, request, button } = fixture();
  request.mockResolvedValueOnce(new Response(secret + claim, { status: 409 }));
  await click();
  expect(button.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  const sent = JSON.stringify(button.editReply.mock.calls);
  expect(sent).toContain("unavailable");
  expect(sent).not.toContain(claim);
  expect(sent).not.toContain(secret);
});

test("a failed private defer blocks issuance and Discord failures never log claim fragments", async () => {
  const { click, button, request } = fixture();
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    button.deferReply.mockRejectedValueOnce(new Error("old token"));
    await click();
    expect(request).not.toHaveBeenCalled();
    button.editReply.mockRejectedValueOnce(new Error(claim + secret));
    await click();
    expect(request).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(warning.mock.calls);
    expect(logged).not.toContain(claim);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain("old token");
  } finally {
    warning.mockRestore();
  }
});

test("a workshop card follows the original mention to verify its designer", async () => {
  const { click, request, get, message } = fixture();
  const post = {
    ...message,
    interactionMetadata: wireNull,
    reference: { messageId: review.sourceMessageId },
  };
  get.mockResolvedValueOnce({
    id: review.sourceMessageId,
    channel_id: review.threadId,
    author: { id: actorId },
  });
  await click({ message: post });
  expect(request).not.toHaveBeenCalled();
  get.mockResolvedValueOnce({
    id: review.sourceMessageId,
    channel_id: review.threadId,
    author: { id: review.userId },
  });
  await click({ message: post });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[1].body).toContain(review.sourceMessageId);
});
