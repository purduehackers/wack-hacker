/** @fileoverview Rehearse Discord effects and mirror eligibility without a gateway or external services. */
import { expect, spyOn, test } from "bun:test";

import { panic, Result } from "better-result";
import { ChannelType, Client, Message, type MessageCreateOptions, SnowflakeUtil } from "discord.js";

import { DISCORD_GUILD_ID, DISCORD_IDS } from "../../community/core/discord/index.ts";
import { autoThread, submission, submissionState } from "../../community/events/auto-thread.ts";
import { emitDashboardMessages } from "../../community/events/emit-dashboard-message.ts";
import { emitShipMessage, deleteShipMessage } from "../../community/events/emit-ship-message.ts";
import { mirrorAllowed } from "../../community/events/ship-scope.ts";
import { createShipsClient } from "../../community/integrations/ships.ts";
import { shipChannels } from "../../community/ships.ts";

const { SHIP, CHECKPOINTS } = DISCORD_IDS.channels;
const pilot = "100000000000000001";
const bot = "100000000000000002";
const human = "100000000000000003";
const rooms = { ship: pilot, checkpoint: pilot };
const valid = "I just finished my embedded machine https://example.org";
const approved = new Set([SHIP, CHECKPOINTS]);
const react = async () => ["👾", "🧩", "🚀"];

function setup(channel: string, text: string) {
  const client = new Client<true>({ intents: [] });
  const notices: MessageCreateOptions[] = [];
  const replies: MessageCreateOptions[] = [];
  const reactions: string[] = [];
  const activity: string[] = [];
  const flags = { eligible: true, optedOut: false, visible: true, unavailable: false };
  const id = SnowflakeUtil.generate().toString();
  const context = {
    client,
    botUserId: bot,
    isBotMention: false,
    renew: async () => flags.eligible,
  };
  const member = { roles: { cache: new Set([DISCORD_IDS.roles.WACKY]) } };
  const guild = {
    id: DISCORD_GUILD_ID,
    members: { resolve: () => member },
    roles: { fetch: async () => ({ id: DISCORD_GUILD_ID }) },
  };
  const posts = new Map<string, Message>();
  const room = {
    type: ChannelType.GuildText,
    name: "ship",
    id: channel,
    guildId: guild.id,
    guild,
    parentId: "100000000000000004",
    permissionsFor: () => ({ has: () => flags.visible }),
    messages: { fetch: async ({ message }: { message: string }) => posts.get(message) },
  };
  Object.assign(client, { user: { id: bot } });
  Object.assign(client.channels, { resolve: () => room, fetch: async () => room });
  const message = Reflect.construct(Message, [
    client,
    {
      id,
      guild_id: guild.id,
      channel_id: channel,
      author: { id: human, username: "Builder", bot: false },
      content: text,
      attachments: [],
      embeds: [],
      type: 0,
      flags: 0,
    },
  ]);
  if (!(message instanceof Message) || !message.inGuild())
    return panic("Discord fixture unavailable");
  posts.set(message.id, message);
  Object.assign(message.author, {
    send: async (options: MessageCreateOptions) => {
      activity.push("notice");
      notices.push(options);
    },
  });
  Object.assign(message, {
    delete: async () => activity.push("delete"),
    fetch: async () => message,
    react: async (emoji: string) => reactions.push(emoji),
    reply: async (options: MessageCreateOptions) => replies.push(options),
    startThread: async () => {
      activity.push("thread");
      return { send: async (options: MessageCreateOptions) => replies.push(options) };
    },
  });
  const privacy = {
    sismember: async (key: string) => {
      if (flags.unavailable) AbortSignal.abort().throwIfAborted();
      return Number(key.includes("opted-in") || flags.optedOut);
    },
  };
  return {
    id,
    message,
    context,
    privacy,
    posts,
    notices,
    replies,
    reactions,
    activity,
    flags,
    room,
    async [Symbol.asyncDispose]() {
      await client.destroy();
    },
  };
}

test("pilot room markers cannot activate public mirroring or cross the allowlist", () => {
  const config = {
    DISCORD_CHANNEL_IDS: [pilot, SHIP, CHECKPOINTS],
    ORGANIZER_CHANNEL_IDS: [pilot],
  };
  const custom = shipChannels(config, {
    WACK_SHIP_CHANNEL_ID: pilot,
    WACK_CHECKPOINTS_CHANNEL_ID: pilot,
    PUBLIC_MIRROR_CHANNEL_IDS: config.DISCORD_CHANNEL_IDS.join(","),
  });
  expect(custom.mirrors.size).toBe(0);
  expect(submission(custom, pilot, "regular chat")).toBe("other");
  expect(submission(custom, pilot, "#ship " + valid)).toBe("ship");
  expect(submission(custom, pilot, "#checkpoints https://example.org")).toBe("checkpoint");
  expect(submission(custom, SHIP, "#ship " + valid)).toBe("other");
  const normal = shipChannels(config, {
    PUBLIC_MIRROR_CHANNEL_IDS: config.DISCORD_CHANNEL_IDS.join(","),
  });
  expect(normal.mirrors).toEqual(approved);
  expect(
    shipChannels({ ...config, ORGANIZER_CHANNEL_IDS: [SHIP] }, { PUBLIC_MIRROR_CHANNEL_IDS: SHIP })
      .mirrors.size,
  ).toBe(0);
  expect(
    shipChannels(
      { ...config, COMMUNITY_CHANNEL_MODES: { [SHIP]: "shadow" } },
      { PUBLIC_MIRROR_CHANNEL_IDS: SHIP },
    ).ship,
  ).toBeUndefined();
  const paused = shipChannels(
    { ...config, COMMUNITY_CHANNEL_MODES: { [CHECKPOINTS]: { threading: "off" } } },
    { PUBLIC_MIRROR_CHANNEL_IDS: CHECKPOINTS },
  );
  expect(paused.ship).toBe(SHIP);
  expect(paused.checkpoint).toBeUndefined();
  expect(paused.mirrors.size).toBe(0);
});

test("pilot checkpoints and both dedicated rooms open a single discussion with three reactions", async () => {
  for (const [room, text] of [
    [pilot, "#checkpoints https://example.org"],
    [SHIP, valid],
    [CHECKPOINTS, "https://example.org"],
  ] as const) {
    await using box = setup(room, text);
    const handler = autoThread(
      room === pilot ? rooms : { ship: SHIP, checkpoint: CHECKPOINTS },
      react,
    );
    expect(Result.isOk(await handler.handle(box.message, box.context))).toBe(true);
    expect(box.activity).toEqual(["thread"]);
    expect(box.reactions).toEqual(await react());
    expect(box.replies).toHaveLength(1);
  }
});

test("a valid pilot ship starts one thread, gives three reactions and celebrates WACKY", async () => {
  await using box = setup(pilot, "#ship " + valid);
  const handler = autoThread(rooms, react);
  expect(handler.dedupKey?.(box.message)).toBe(box.id);
  expect(Result.isOk(await handler.handle(box.message, box.context))).toBe(true);
  expect(box.activity).toEqual(["thread"]);
  expect(box.reactions).toEqual(await react());
  expect(box.replies).toHaveLength(1);
  expect(box.replies[0]?.content).toContain("👾 🧩 🚀");
  expect(box.replies[0]?.nonce).toBe(box.id);
});

test("an explicit pilot test can fail validation without losing a message", async () => {
  await using box = setup(pilot, "#ship one two three four five https://example.org");
  await autoThread(rooms, react).handle(box.message, box.context);
  expect(box.activity).toEqual([]);
  expect(box.replies[0]?.content).toContain("five words");
});

test("only dedicated channels remove bad submissions and send the original text privately", async () => {
  await using box = setup(SHIP, "one two three four five https://example.org");
  const handler = autoThread({ ship: SHIP, checkpoint: CHECKPOINTS }, react);
  box.flags.eligible = false;
  await handler.handle(box.message, box.context);
  expect(box.activity).toEqual([]);
  box.flags.eligible = true;
  await handler.handle(box.message, box.context);
  expect(box.activity).toEqual(["delete", "notice"]);
  expect(box.notices[0]?.content).toContain(box.message.content);
});

test("a forwarded attachment meets the evidence rule but cannot publish without its original", async () => {
  await using box = setup(SHIP, "one two three four five six");
  expect(submissionState(box.message, "ship")).toBe("missing-evidence");
  Object.assign(box.message, {
    messageSnapshots: new Map([
      ["snapshot", { content: "", attachments: new Map([["media", {}]]) }],
    ]),
  });
  expect(submissionState(box.message, "ship")).toBe("valid");
  expect(await mirrorAllowed(box.message, approved, box.privacy)).toBe(false);
});

test("withdrawal, denied visibility, edits and Redis failure block publication", async () => {
  await using box = setup(SHIP, valid);
  const allowed = () => mirrorAllowed(box.message, approved, box.privacy);
  expect(await allowed()).toBe(true);
  box.flags.visible = false;
  expect(await allowed()).toBe(false);
  box.flags.visible = true;
  box.flags.optedOut = true;
  expect(await allowed()).toBe(false);
  box.flags.optedOut = false;
  box.flags.unavailable = true;
  expect(await allowed()).toBe(false);
  box.flags.unavailable = false;
  await using edit = setup(SHIP, "I replaced this post");
  box.posts.set(box.id, edit.message);
  expect(await allowed()).toBe(false);
  box.posts.clear();
  expect(await allowed()).toBe(false);
});

test("a gallery retry rechecks access after the first ambiguous response", async () => {
  using cleanup = new DisposableStack();
  const send = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("unavailable", { status: 503 }),
  );
  cleanup.defer(() => send.mockRestore());
  const client = createShipsClient({ apiKey: "test" });
  let calls = 0;
  const result = await client.createShip(
    {
      userId: human,
      username: "Builder",
      avatarUrl: "https://example.org/avatar",
      messageId: "100000000000000004",
      title: undefined,
      content: valid,
      attachments: [],
    },
    async () => ++calls === 1,
  );
  expect(Result.isError(result)).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(calls).toBe(2);
});

test("public mirrors honor the same opt-out and target after a replay", async () => {
  await using box = setup(SHIP, valid);
  using cleanup = new DisposableStack();
  const send = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
  cleanup.defer(() => send.mockRestore());
  const handlers = emitDashboardMessages({
    apiUrl: "https://example.org",
    apiToken: "fixture",
    redis: box.privacy,
    rooms: approved,
  });
  const publish = handlers.find((item) => item.kind === "message");
  if (!publish) return panic("No dashboard handler");
  expect(Result.isOk(await publish.handle(box.message, box.context))).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toBe("https://example.org/discord/bot");
  expect(send.mock.calls[0]?.[1]?.body).toContain(box.id);
  expect(send.mock.calls[0]?.[1]?.redirect).toBe("error");
  box.flags.optedOut = true;
  await publish.handle(box.message, box.context);
  box.flags.optedOut = false;
  box.flags.eligible = false;
  await publish.handle(box.message, box.context);
  expect(send).toHaveBeenCalledTimes(1);
});

test("gallery publication requires consent, and a later deletion still removes the old entry", async () => {
  await using box = setup(SHIP, valid);
  using cleanup = new DisposableStack();
  const send = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ id: "entry" }))
    .mockResolvedValueOnce(new Response("missing", { status: 404 }));
  cleanup.defer(() => send.mockRestore());
  const gallery = createShipsClient({ apiKey: "fixture" });
  const publish = emitShipMessage(gallery, box.privacy, approved);
  expect(Result.isOk(await publish.handle(box.message, box.context))).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[1]?.body).toContain(box.id);
  box.flags.optedOut = true;
  await publish.handle(box.message, box.context);
  expect(send).toHaveBeenCalledTimes(1);
  const removal = deleteShipMessage(gallery);
  expect(Result.isOk(await removal.handle(box.message, box.context))).toBe(true);
  expect(send.mock.calls[1]?.[0]).toBe("https://ships.purduehackers.com/api/ships/" + box.id);
  expect(send.mock.calls[1]?.[1]?.method).toBe("DELETE");
});
