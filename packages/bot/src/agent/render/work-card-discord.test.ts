/** @fileoverview Click real work card buttons through Discord.js with the REST transport offline. */
import { expect, mock, spyOn, test } from "bun:test";

import { RequestMethod } from "@discordjs/rest";
import type { TaskControl } from "@repo/shared/conversations";
import { DISCORD_IDS } from "@repo/shared/discord";
import type { CancelRequestPayload, RenderIntent, RenderTarget } from "@repo/shared/wire";
import { Result } from "better-result";
import {
  ButtonInteraction,
  ChannelType,
  Client,
  Guild,
  MessageFlags,
  PermissionFlagsBits,
  Routes,
} from "discord.js";
import { z } from "zod";

import { createWorkCardInteractionHandler } from "./work-card-interaction.ts";
import { renderWorkCard } from "./work-card.ts";

const guildId = "100000000000000005";
const parentId = "100000000000000006";
const threadId = "100000000000000007";
const viewerId = "100000000000000008";
const requesterId = "100000000000000009";
const anchorMessageId = "100000000000000010";
const messageId = "100000000000000011";
const appId = "100000000000000012";
const interactionId = "100000000000000013";
const dispatchId = "c9b24619-5475-4e40-aeb0-803eeb06df88";
const sessionId = "session-private";
const organizer = DISCORD_IDS.roles.ORGANIZER;
const timestamp = "2026-10-19T12:00:00.000Z";
const title = "Update the event";
// The heading clips the card, but the answer still fits in a single private reply.
const answer = "Private answer 🪿".padEnd(1_860, ".");
const read = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;
const manage = read | PermissionFlagsBits.ManageThreads;
const control: TaskControl = { sessionId, eveTurnId: "turn", capability: "exact-turn-cancel-v1" };
const response = z.object({ content: z.string() });

type Action = "details" | "result" | "stop";

interface Scenario {
  readonly requester?: boolean;
  readonly thread?: boolean;
  readonly signedPermissions?: bigint;
  readonly currentPermissions?: bigint;
  readonly cachedOrganizer?: boolean;
  readonly currentOrganizer?: boolean;
  readonly missingGuildMember?: boolean;
  readonly membership?: "absent" | "mismatch";
  readonly wrongParent?: boolean;
  readonly text?: string;
  readonly rejectUpload?: boolean;
}

function discordFixture(options: Scenario) {
  const client = new Client({ intents: [] });
  const user = {
    id: options.requester ? requesterId : viewerId,
    username: "viewer",
    discriminator: "0",
  };
  const cached = {
    user,
    joined_at: timestamp,
    roles: options.cachedOrganizer ? [organizer] : [],
    permissions: String(options.signedPermissions ?? read),
  };
  const parent = {
    id: parentId,
    type: ChannelType.GuildText,
    guild_id: guildId,
    permission_overwrites: [],
  };
  const thread = {
    id: threadId,
    type: ChannelType.PrivateThread,
    guild_id: guildId,
    parent_id: parentId,
    owner_id: appId,
  };
  const channel = options.thread ? thread : parent;
  const roles = [
    { id: guildId, name: "@everyone", permissions: String(read) },
    { id: organizer, name: "Organizer", permissions: "0" },
  ];
  // Construct the SDK cache and interaction without a gateway connection.
  const guild: Guild = Reflect.construct(Guild, [
    client,
    {
      id: guildId,
      owner_id: appId,
      roles,
      members: [cached],
      channels: [parent],
      threads: [thread],
    },
  ]);
  client.guilds.cache.set(guildId, guild);
  const fresh = options.currentPermissions ?? read;
  const overwrite = {
    type: 1,
    id: user.id,
    allow: String(fresh & ~read),
    deny: String(manage & ~fresh),
  };
  const current = {
    ...cached,
    roles: options.currentOrganizer ? [organizer] : [],
    permissions: String(fresh),
  };
  const membership = {
    id: threadId,
    user_id: options.membership === "mismatch" ? appId : user.id,
    flags: 0,
    join_timestamp: timestamp,
  };
  const resources = new Map<string, unknown>([
    [`/guilds/${guildId}/members/${user.id}`, options.missingGuildMember ? undefined : current],
    [`/channels/${parentId}`, { ...parent, permission_overwrites: [overwrite] }],
    [`/channels/${threadId}`, thread],
    [
      `/channels/${threadId}/thread-members/${user.id}`,
      options.membership === "absent" ? undefined : membership,
    ],
  ]);
  return { client, channel, cached, resources };
}

function fixture(action: Action, options: Scenario) {
  const { client, channel, cached, resources } = discordFixture(options);
  const channelId = channel.id;
  const source = { dispatchId, continuationKey: channelId, messageId };
  const target: RenderTarget = {
    ...source,
    channelId,
    requesterUserId: requesterId,
    anchorMessageId,
    authChannelId: options.wrongParent ? viewerId : parentId,
    authThreadId: options.thread ? threadId : undefined,
  };
  const intent: RenderIntent = {
    ...source,
    sessionId,
    eveTurnId: control.eveTurnId,
    revision: 3,
    phase: action === "stop" ? "streaming" : "completed",
    text: options.text ?? answer,
    activity: "calling cms_events_update",
  };
  const card = renderWorkCard({ intent, target, title, control, canCancel: true });
  const button = card.components[0]?.components.find(({ custom_id }) =>
    custom_id.endsWith(`:${action}`),
  );
  expect(button).toBeDefined();
  const message = {
    id: anchorMessageId,
    channel_id: channelId,
    timestamp,
    author: { id: appId, username: "wack", discriminator: "0", bot: true },
    content: card.text,
    components: card.components,
    embeds: [],
    attachments: [],
    mentions: [],
    mention_roles: [],
  };
  const interaction: ButtonInteraction = Reflect.construct(ButtonInteraction, [
    client,
    {
      id: interactionId,
      application_id: appId,
      type: 3,
      token: "offline",
      version: 1,
      channel,
      guild_id: guildId,
      member: cached,
      locale: "en-US",
      entitlements: [],
      authorizing_integration_owners: {},
      attachment_size_limit: 16_777_216,
      data: { component_type: 2, custom_id: button?.custom_id },
      message,
    },
  ]);
  return { client, interaction, intent, target, message, resources };
}

async function click(action: Action, options: Scenario = {}) {
  const { client, interaction, intent, target, message, resources } = fixture(action, options);
  const commands: CancelRequestPayload[] = [];
  const errors: unknown[] = [];
  const handler = createWorkCardInteractionHandler({
    guildId,
    renders: {
      intent: async () => Result.ok(intent),
      target: async () => Result.ok(target),
      projection: async () =>
        Result.ok({
          anchorMessageId,
          overflow: [],
          appliedRevision: intent.revision,
          workCard: { title },
        }),
    },
    cancellations: { read: async () => control },
    flow: {
      supportsCancel: async () => true,
      cancel: async (payload) => {
        commands.push(payload);
        return "accepted";
      },
    },
    reporter: { emit: (event) => errors.push(event), captureDefect: (cause) => errors.push(cause) },
  });
  const missing = mock(async () => undefined).mockRejectedValue(
    Object.assign(new Error("Missing member"), { status: 404 }),
  );
  const refused = mock(async () => undefined).mockRejectedValue(
    Object.assign(new Error("Upload refused"), { status: 413 }),
  );
  const delivered: string[] = [];
  const request = spyOn(client.rest, "request").mockImplementation(
    async ({ method, fullRoute, body, files }) => {
      if (method === RequestMethod.Get) return resources.get(fullRoute) ?? missing();
      if (fullRoute.startsWith("/interactions/")) return {};
      if (files?.length && options.rejectUpload) return refused();
      const content = response.safeParse(body).data?.content ?? "";
      delivered.push(content);
      return { ...message, content, components: [], flags: MessageFlags.Ephemeral };
    },
  );
  try {
    expect(await handler(interaction)).toBe(true);
    const [ack, ...calls] = request.mock.calls.map(([call]) => call);
    expect(ack).toMatchObject({
      method: RequestMethod.Post,
      fullRoute: Routes.interactionCallback(interactionId, "offline"),
      body: { data: { flags: MessageFlags.Ephemeral } },
    });
    const reads = calls
      .filter((call) => call.method === RequestMethod.Get)
      .map((call) => call.fullRoute);
    for (const route of reads) expect(resources.has(route)).toBe(true);
    const writes = calls.filter((call) => call.method !== RequestMethod.Get);
    expect(writes[0]?.method).toBe(RequestMethod.Patch);
    for (const { method, fullRoute, body } of writes) {
      expect(body).toMatchObject({ allowed_mentions: { parse: [] } });
      if (method === RequestMethod.Patch) {
        expect(fullRoute).toBe(Routes.webhookMessage(appId, "offline", "@original"));
      } else {
        expect(method).toBe(RequestMethod.Post);
        expect(fullRoute).toBe(Routes.webhook(appId, "offline"));
        expect(body).toMatchObject({ flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds });
      }
    }
    return { commands, errors, reads, writes, delivered, result: delivered.join("") };
  } finally {
    request.mockRestore();
    await client.destroy();
  }
}

test("Details refreshes member and channel before showing requester or organizer diagnostics", async () => {
  const requester = await click("details", { requester: true });
  expect(requester.reads).toContain(`/guilds/${guildId}/members/${requesterId}`);
  expect(requester.reads).toContain(`/channels/${parentId}`);
  expect(requester.result).toContain(sessionId);
  expect(requester.errors).toEqual([]);
  const demoted = await click("details", { cachedOrganizer: true });
  expect(demoted.result).toContain(title);
  expect(demoted.result).not.toContain(sessionId);
  expect(demoted.result).not.toContain("cms_events_update");
  expect((await click("details", { currentOrganizer: true })).result).toContain(sessionId);
});

test("Full result requires both read permissions at click and refresh, even for the requester", async () => {
  for (const permission of [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory,
  ]) {
    for (const scenario of [
      { signedPermissions: permission },
      { currentPermissions: permission },
    ]) {
      const denied = await click("result", { requester: true, ...scenario });
      expect(denied.result).toContain("no longer have access");
    }
  }
  expect((await click("result", { missingGuildMember: true })).result).toContain(
    "no longer have access",
  );
});

test("Private threads require the right parent and a fresh matching membership", async () => {
  const member = await click("result", { thread: true });
  expect(member.reads).toContain(`/channels/${threadId}/thread-members/${viewerId}`);
  expect(member.result).toBe(answer);
  const denied: Scenario[] = [
    { wrongParent: true },
    { membership: "mismatch" },
    { membership: "absent" },
    { currentPermissions: PermissionFlagsBits.ViewChannel },
  ];
  for (const scenario of denied) {
    expect(
      (await click("result", { thread: true, requester: true, ...scenario })).result,
    ).toContain("no longer have access");
  }
});

test("A nonmember with revoked ManageThreads cannot read the private result", async () => {
  const manager: Scenario = {
    thread: true,
    membership: "absent",
    signedPermissions: manage,
    currentPermissions: manage,
  };
  expect((await click("result", manager)).result).toBe(answer);
  for (const permissions of [{ currentPermissions: read }, { signedPermissions: read }]) {
    const denied = await click("result", { ...manager, ...permissions });
    expect(denied.reads).toContain(`/channels/${threadId}/thread-members/${viewerId}`);
    expect(denied.result).toContain("no longer have access");
    expect(denied.result).not.toContain("Private answer");
    expect(denied.writes[0]?.files ?? []).toEqual([]);
  }
});

test("A successful private upload sends the complete answer once", async () => {
  const text = answer.repeat(3);
  const { writes, errors } = await click("result", { text });
  expect(writes).toHaveLength(1);
  expect(writes[0]?.files?.[0]).toMatchObject({
    name: "wack-response.md",
    data: Buffer.from(text),
  });
  expect(errors).toEqual([]);
});

test("A failed attachment stays private and preserves every UTF-8 byte across follow-ups", async () => {
  const text = "@everyone" + "🪿".repeat(3_000);
  const { writes, errors, delivered } = await click("result", { text, rejectUpload: true });
  expect(writes[0]?.files?.[0]?.data).toEqual(Buffer.from(text));
  expect(writes[1]?.method).toBe(RequestMethod.Patch);
  expect(writes[1]?.body).toMatchObject({ attachments: [], components: [] });
  expect(writes.length).toBeGreaterThan(2);
  for (const call of writes.slice(2)) expect(call.method).toBe(RequestMethod.Post);
  // Encode each message separately so a split surrogate pair cannot pass by recombining.
  expect(Buffer.concat(delivered.map((chunk) => Buffer.from(chunk)))).toEqual(Buffer.from(text));
  expect(errors).toMatchObject([{ op: "agent.work-card.upload" }]);
});

test("Stop submits only for a current requester with private thread access", async () => {
  const request = { thread: true, requester: true };
  const allowed = await click("stop", { ...request, cachedOrganizer: true });
  expect(allowed.commands).toMatchObject([
    {
      principal: { userId: requesterId, memberRoles: [] },
      interactionId,
      channelId: threadId,
      renderRevision: 3,
      dispatchId,
      sessionId,
      eveTurnId: "turn",
      anchorMessageId,
    },
  ]);
  expect(allowed.result).toContain("Stop requested");
  const denied: Scenario[] = [
    { membership: "absent" },
    { currentPermissions: PermissionFlagsBits.ViewChannel },
    { requester: false, currentOrganizer: true },
  ];
  for (const scenario of denied)
    expect((await click("stop", { ...request, ...scenario })).commands).toEqual([]);
});
