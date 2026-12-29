import { expect, spyOn, test } from "bun:test";

import { DISCORD_IDS } from "@repo/shared/discord";
import type { InteractionPayload, RenderIntent, RenderTarget } from "@repo/shared/wire";
import { Result } from "better-result";
import { ButtonInteraction, Client, Guild } from "discord.js";
import { z } from "zod";

import { parseLocator, renderHitl } from "./components.ts";
import { createHitlInteractionHandler } from "./interaction.ts";

const requesterId = "100000000000000001";
const channelId = "100000000000000002";
const guildId = "100000000000000003";
const messageId = "100000000000000004";
const dispatchId = "53ca2d9e-8f6b-4c7f-a129-651fe321b035";
const user = { id: requesterId, username: "requester", discriminator: "0" };
const approver = { ...user, id: "100000000000000007", username: "approver" };
const message = {
  id: messageId,
  channel_id: channelId,
  author: user,
  content: "Approve operation?",
  timestamp: "2026-10-19T12:00:00.000Z",
  components: [
    { type: 1, components: [{ type: 2, custom_id: "approve", label: "Approve", style: 3 }] },
  ],
  embeds: [],
  attachments: [],
  mentions: [],
  mention_roles: [],
};

function intent(secondParty: boolean): RenderIntent {
  return {
    dispatchId,
    continuationKey: channelId,
    messageId,
    sessionId: "session",
    eveTurnId: "turn",
    revision: 1,
    phase: "streaming",
    text: "",
    activity: "waiting for input…",
    inputRequests: [
      {
        kind: "tool-approval",
        approvalMode: secondParty ? "second-party" : undefined,
        requestId: "request",
        recipientUserId: requesterId,
        prompt: "Approve operation?",
        options: [{ id: "approve", label: "Approve" }],
      },
    ],
  };
}

test("approval notices name the person or role that can decide", () => {
  const direct = renderHitl(intent(false));
  expect(direct.notice).toBe(`<@${requesterId}>, I need your approval.\n> Approve operation?`);
  const other = renderHitl(intent(true));
  expect(other.notice).toBe("A different organizer needs to approve this.\n> Approve operation?");
  expect(other.mentionUserIds).toEqual([]);
});

function discordFixture(secondParty: boolean) {
  const client = new Client({ intents: [] });
  const organizer = DISCORD_IDS.roles.ORGANIZER;
  const cachedMembers = [user, approver].map((account) => ({
    user: account,
    roles: [organizer],
    joined_at: message.timestamp,
  }));
  // Exercise Discord's internal constructors without connecting a test client.
  const guild: Guild = Reflect.construct(Guild, [
    client,
    {
      id: guildId,
      roles: [{ id: organizer, name: "Organizer" }],
      members: cachedMembers,
    },
  ]);
  client.guilds.cache.set(guildId, guild);
  const current = intent(secondParty);
  const view = renderHitl(current);
  const button = view.components[0]?.components[0];
  const control = button && "custom_id" in button ? button.custom_id : undefined;
  expect(control).toBe(`eve-hitl:i:${dispatchId}:1:0:o0`);
  const interaction: ButtonInteraction = Reflect.construct(ButtonInteraction, [
    client,
    {
      id: "100000000000000005",
      application_id: "100000000000000006",
      type: 3,
      token: "test-token",
      version: 1,
      channel: { id: channelId, type: 0 },
      guild_id: guildId,
      user: secondParty ? approver : user,
      locale: "en-US",
      entitlements: [],
      authorizing_integration_owners: {},
      attachment_size_limit: 1000,
      data: { component_type: 2, custom_id: control },
      message,
    },
  ]);
  return { client, cachedMembers, interaction, view, initial: current };
}

interface Submission {
  readonly rejection?: "before" | "after";
  readonly secondParty?: boolean;
  readonly revoked?: string;
  readonly revision?: number;
}

async function submit({ rejection, secondParty = false, revoked, revision = 1 }: Submission) {
  const { client, cachedMembers, interaction, view, initial } = discordFixture(secondParty);
  let current = { ...initial, revision };
  const publicWrites: string[] = [];
  const receipts: string[] = [];
  const failures: unknown[] = [];
  const answers: InteractionPayload[] = [];
  const get = spyOn(client.rest, "get").mockImplementation(async (route) => {
    const member = cachedMembers.find(({ user: account }) => route.endsWith("/" + account.id));
    return member && member.user.id === revoked ? { ...member, roles: [] } : member;
  });
  const post = spyOn(client.rest, "post").mockResolvedValue({});
  const patch = spyOn(client.rest, "patch").mockImplementation(async (route, options) => {
    if (route.startsWith("/channels/")) publicWrites.push(route);
    const content = z.object({ body: z.object({ content: z.string() }) }).safeParse(options).data
      ?.body.content;
    if (content !== undefined) receipts.push(content);
    return { ...message, content: content ?? "", flags: 64 };
  });
  const target: RenderTarget = {
    dispatchId,
    continuationKey: channelId,
    messageId,
    channelId,
    authChannelId: channelId,
    requesterUserId: requesterId,
    anchorMessageId: messageId,
  };
  const repaintRejected = () => {
    current = { ...current, revision: 2 };
  };
  const handler = createHitlInteractionHandler({
    guildId,
    flow: {
      answer: async ({ payload }) => {
        answers.push(payload);
        if (rejection === "before") repaintRejected();
        return { status: "accepted" };
      },
    },
    renders: {
      intent: async () => Result.ok(current),
      target: async () => Result.ok(target),
      projection: async () =>
        Result.ok({
          anchorMessageId: messageId,
          overflow: [],
          appliedRevision: current.revision,
        }),
    },
    challenges: { challenge: async () => Result.ok(undefined) },
    reporter: {
      emit: (event) => failures.push(event),
      captureDefect: (error) => failures.push(error),
    },
  });
  try {
    expect(await handler(interaction)).toBe(true);
    if (rejection === "after") repaintRejected();
    expect(failures).toEqual([]);
    expect(publicWrites).toEqual([]);
    expect(interaction.message.components).toHaveLength(1);
    return { answers, receipts, current, mentions: view.mentionUserIds };
  } finally {
    post.mockRestore();
    patch.mockRestore();
    get.mockRestore();
    await client.destroy();
  }
}

test("a submission receipt leaves the controls intact before or after Eve rejects it", async () => {
  for (const rejection of ["before", "after"] as const) {
    const { current, receipts, answers, mentions } = await submit({ rejection });
    expect(answers).toMatchObject([
      {
        requestId: "request",
        interactionId: "100000000000000005",
        optionId: "approve",
        renderRevision: 1,
      },
    ]);
    expect(receipts).toEqual(["Response submitted."]);
    expect(current.revision).toBe(2);
    expect(current.inputRequests).toHaveLength(1);
    expect(mentions).toEqual([requesterId]);
  }
});

test("a superseded control never reaches the agent", async () => {
  const { receipts, answers } = await submit({ revision: 2 });
  expect(answers).toHaveLength(0);
  expect(receipts).toEqual(["This input request is stale or has already been handled."]);
});

test("a second-party approval requires current roles for both members", async () => {
  for (const revoked of [requesterId, approver.id]) {
    const { answers, receipts } = await submit({ secondParty: true, revoked });
    expect(answers).toHaveLength(0);
    expect(receipts).toEqual([
      revoked === requesterId
        ? "The requester is no longer authorized for this action."
        : "A different organizer must answer this approval request.",
    ]);
  }
  const { answers, mentions } = await submit({ secondParty: true });
  expect(answers).toMatchObject([
    {
      principal: { userId: approver.id, memberRoles: [DISCORD_IDS.roles.ORGANIZER] },
      approvalRequester: { userId: requesterId, memberRoles: [DISCORD_IDS.roles.ORGANIZER] },
    },
  ]);
  expect(mentions).toHaveLength(0);
});

test("control IDs require valid decimal indices and a positive revision", () => {
  const prefix = `eve-hitl:i:${dispatchId}:`;
  for (const suffix of [
    "0:0:o0",
    "1e1:0:o0",
    "1::o1",
    "1:0:s",
    "1:0:o9007199254740992",
    "1:0:m:0",
  ]) {
    expect(Result.isError(parseLocator(prefix + suffix))).toBe(true);
  }
  expect(parseLocator(prefix + "1:0:s25")).toMatchObject({
    value: { action: "select", index: 25 },
  });
  expect(parseLocator(prefix + "1:0:m")).toMatchObject({ value: { action: "modal" } });
  expect(parseLocator(`eve-hitl:a:${dispatchId}:1:2`)).toMatchObject({
    value: { kind: "authorization", authorizationIndex: 2 },
  });
});
