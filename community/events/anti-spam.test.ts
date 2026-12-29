/** @fileoverview Simulate gateway events and Discord REST responses without a bot token. */
import { afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";

import type { RequestData } from "@discordjs/rest";
import { MessageFlags, MessageType, RESTJSONErrorCodes, Routes } from "discord-api-types/v10";
import { DiscordAPIError } from "discord.js";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { Result } from "../../shared/core/result/index.ts";
import { createSpamDetector } from "./anti-spam.ts";
import directMessage from "./fixtures/discord-text-message.json" with { type: "json" };

const AUTHOR = "100000000000000001";
const ALERT = "100000000000000002";
const ALERT_CHANNEL = "100000000000000003";
const TEXT = "Repeated message";
type Post = Parameters<ReturnType<typeof createSpamDetector>["observe"]>[0];

function discordMessage(message: Post) {
  return {
    ...directMessage,
    id: message.id,
    channel_id: message.channelId,
    content: message.content,
    author: { id: message.author.id },
  };
}

function fixture() {
  const policy = {
    destination: ALERT_CHANNEL,
    observe: mock((_id: string) => true),
    owns: mock((_id: string) => true),
    privateRoom: mock(async () => true),
    renew: mock(async () => true),
  };
  const detector = createSpamDetector(policy);
  const live = new Map<string, ReturnType<typeof discordMessage>>();
  const send = mock(async (_text: string) => ({}));
  const rest = {
    get: mock(async (route: string): Promise<unknown> => live.get(route)),
    delete: mock(async (route: string) => live.delete(route)),
    post: mock(async (_path: string, _options?: RequestData) => ({ id: ALERT })),
    patch: mock(async (_path: string, _options?: RequestData) => ({ id: ALERT })),
  };

  function post(index: number, overrides: Partial<Post> = {}): Post {
    const message: Post = {
      author: { id: AUTHOR, send },
      id: `110${String(index).padStart(15, "0")}`,
      channelId: `120${String(index).padStart(15, "0")}`,
      guildId: DISCORD_GUILD_ID,
      type: MessageType.Default,
      client: { rest },
      createdTimestamp: Date.now(),
      content: TEXT,
      attachments: new Map(),
      messageSnapshots: { size: 0 },
      stickers: { size: 0 },
      components: [],
      embeds: [],
      flags: { bitfield: 0 },
      ...overrides,
    };
    live.set(Routes.channelMessage(message.channelId, message.id), discordMessage(message));
    return message;
  }

  const four = (overrides: Partial<Post> = {}) =>
    [1, 2, 3, 4].map((index) => post(index, overrides));
  const run = (messages: Post[]) => Promise.all(messages.map(detector.observe));
  return { live, rest, send, post, four, run, observe: detector.observe, policy };
}

function unknownMessage() {
  const code = RESTJSONErrorCodes.UnknownMessage;
  return new DiscordAPIError(
    { code, message: "Unknown Message" },
    code,
    404,
    "DELETE",
    "https://discord.com/api/v10/channels/1/messages/2",
    {},
  );
}

test("concurrent copies share one alert, one DM and one delete per copy", async () => {
  const f = fixture();
  const copies = [...f.four(), f.post(5), f.post(6)];
  const results = await f.run(copies);
  expect(results.every((entry) => Result.isOk(entry))).toBe(true);
  expect(f.rest.get).toHaveBeenCalledTimes(6);
  expect(f.rest.delete.mock.calls.map(([route]) => route)).toEqual(
    copies.map((message) => Routes.channelMessage(message.channelId, message.id)),
  );
  expect(f.rest.post).toHaveBeenCalledTimes(1);
  expect(f.rest.post.mock.calls[0]?.[0]).toBe(Routes.channelMessages(ALERT_CHANNEL));
  expect(f.rest.patch).toHaveBeenCalledTimes(2);
  expect(f.rest.patch.mock.calls[1]?.[0]).toBe(Routes.channelMessage(ALERT_CHANNEL, ALERT));
  for (const [, options] of [...f.rest.post.mock.calls, ...f.rest.patch.mock.calls])
    expect(options?.body).toMatchObject({ allowed_mentions: { parse: [] } });
  expect(f.rest.patch.mock.calls[1]?.[1]?.body).toMatchObject({
    content: expect.stringContaining("Removed 6 of 6"),
  });
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("replays, stale posts, other authors and repeated channels cannot supply a fourth channel", async () => {
  const f = fixture();
  const replay = f.post(1);
  await f.run([
    replay,
    f.post(2),
    f.post(3),
    replay,
    f.post(4, { channelId: replay.channelId }),
    f.post(5, { createdTimestamp: Date.now() - 120_001 }),
    f.post(6, { author: { id: "other", send: f.send } }),
    f.post(7, { guildId: "other-guild" }),
  ]);
  expect(f.rest.post).not.toHaveBeenCalled();
  expect(f.rest.delete).not.toHaveBeenCalled();
});

test("any different text in the window suppresses moderation", async () => {
  const f = fixture();
  await f.run([f.post(0, { content: TEXT + " " }), ...f.four()]);
  expect(f.rest.post).not.toHaveBeenCalled();
  expect(f.rest.delete).not.toHaveBeenCalled();
});

test("a room outside the pilot cannot trigger an alert or delete", async () => {
  const f = fixture();
  f.policy.observe.mockReturnValueOnce(false);
  await f.run(f.four());
  expect(f.rest.post).not.toHaveBeenCalled();
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test("without deletion ownership an authorized organizer gets links only", async () => {
  const f = fixture();
  f.policy.owns.mockReturnValueOnce(false);
  await f.run(f.four());
  expect(f.rest.post).toHaveBeenCalledTimes(1);
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test("a public alert room prevents all moderation effects", async () => {
  const f = fixture();
  f.policy.privateRoom.mockResolvedValue(false);
  await f.run(f.four());
  expect(f.rest.post).not.toHaveBeenCalled();
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test("a lease lost during verification fences alerts, removals and DMs", async () => {
  const f = fixture();
  f.policy.renew.mockResolvedValueOnce(true).mockResolvedValue(false);
  await f.run(f.four());
  expect(f.rest.get).toHaveBeenCalledTimes(4);
  expect(f.rest.post).not.toHaveBeenCalled();
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test("revoking the organizer audience while copies are checked blocks the alert", async () => {
  const f = fixture();
  f.policy.privateRoom.mockResolvedValueOnce(true).mockResolvedValue(false);
  await f.run(f.four());
  expect(f.rest.post).not.toHaveBeenCalled();
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test("new information during verification prevents removal", async () => {
  const f = fixture();
  const run = f.run(f.four());
  await f.observe(f.post(5, { content: "different" }));
  await run;
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

const picture = new Map([["asset", { name: "image.png", size: 101, contentType: "image/png" }]]);
test.each([
  { content: "", messageSnapshots: { size: 1 } },
  { content: "   " },
  { messageSnapshots: { size: 1 } },
  { flags: { bitfield: MessageFlags.HasSnapshot } },
  { type: MessageType.Reply },
  { attachments: picture },
  { stickers: { size: 1 } },
  { embeds: { length: 1 } },
  { components: { length: 1 } },
  { editedTimestamp: Date.now() },
])("ambiguous matches only link to the copies for review %j", async (fields) => {
  const f = fixture();
  const copies = f.four(fields);
  await f.run(copies);
  expect(f.rest.post).toHaveBeenCalledTimes(1);
  expect(f.rest.post.mock.calls[0]?.[1]?.body).toMatchObject({
    content: expect.stringContaining("https://discord.com/channels/"),
  });
  expect(f.rest.get).not.toHaveBeenCalled();
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test.each([
  { edited_timestamp: "2026-12-23T00:01:00Z" },
  { content: "new text" },
  { author: { id: "other" } },
  { channel_id: "other" },
  { id: "other" },
  { attachments: [{ id: "file" }] },
  { type: MessageType.Reply },
  { webhook_id: "other" },
  { flags: MessageFlags.HasSnapshot },
  { poll: { question: { text: "Pasta?" } } },
  { message_reference: { type: 1 } },
  { message_snapshots: [{ message: { content: "forward" } }] },
  { sticker_items: [{ id: "sticker" }] },
])("fresh verification rejects an altered or unrelated copy %j", async (change) => {
  const f = fixture();
  const first = f.post(1);
  const route = Routes.channelMessage(first.channelId, first.id);
  f.rest.get.mockResolvedValueOnce({ ...f.live.get(route), ...change });
  await f.run([first, f.post(2), f.post(3), f.post(4)]);
  expect(f.rest.get).toHaveBeenCalledTimes(4);
  expect(f.rest.post).toHaveBeenCalledTimes(1);
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test("another moderator's removals do not count as ours", async () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) f.rest.delete.mockRejectedValueOnce(unknownMessage());
  const result = await f.run(f.four());
  expect(result.every((entry) => Result.isOk(entry))).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
  expect(f.rest.post).toHaveBeenCalledTimes(1);
});

test("a missing copy during verification leaves only three verified channels", async () => {
  const f = fixture();
  f.rest.get.mockRejectedValueOnce(unknownMessage());
  const result = await f.run(f.four());
  expect(result.every((entry) => Result.isOk(entry))).toBe(true);
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test("a failed removal is reported and rechecked on the next copy, even when DMs fail", async () => {
  const f = fixture();
  f.rest.delete.mockRejectedValueOnce(new Error("missing permission"));
  f.send.mockRejectedValueOnce(new Error("DMs closed"));
  const results = await f.run(f.four());
  expect(results[3]).toMatchObject({
    status: "error",
    error: { detail: expect.stringContaining("missing permission") },
  });
  expect(f.rest.post.mock.calls[0]?.[1]?.body).toMatchObject({
    content: expect.stringContaining("Removed 3 of 4"),
  });
  expect(f.send).toHaveBeenCalledTimes(1);
  await f.observe(f.post(5));
  expect(f.rest.get).toHaveBeenCalledTimes(6);
  expect(f.rest.delete).toHaveBeenCalledTimes(6);
  expect(f.rest.delete.mock.calls[4]).toEqual(f.rest.delete.mock.calls[0]);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("a failed alert edit leaves the original alert in use", async () => {
  const f = fixture();
  await f.run(f.four());
  f.rest.patch.mockRejectedValueOnce(new Error("write failed"));
  expect(Result.isError(await f.observe(f.post(5)))).toBe(true);
  expect(Result.isOk(await f.observe(f.post(6)))).toBe(true);
  expect(f.rest.patch).toHaveBeenCalledTimes(2);
  expect(f.rest.post).toHaveBeenCalledTimes(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("a failed read prevents all deletions until a fresh check succeeds", async () => {
  const f = fixture();
  f.rest.get.mockRejectedValueOnce(new Error("cannot read history"));
  const attempts = await f.run(f.four());
  expect(attempts[3]).toMatchObject({ status: "error" });
  expect(f.rest.delete).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  await f.observe(f.post(5));
  expect(f.rest.delete).toHaveBeenCalledTimes(5);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("a missing message no longer needs a read or a delete on later copies", async () => {
  const f = fixture();
  f.rest.get.mockRejectedValueOnce(unknownMessage());
  await f.run(f.four());
  await f.observe(f.post(5));
  expect(f.rest.get).toHaveBeenCalledTimes(8);
  expect(f.rest.delete).toHaveBeenCalledTimes(4);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("a failed initial alert can recover without deleting or notifying twice", async () => {
  const f = fixture();
  f.rest.post.mockRejectedValueOnce(new Error("alert unavailable"));
  const attempts = await f.run(f.four());
  expect(attempts[3]).toMatchObject({ status: "error" });
  expect(f.rest.delete).toHaveBeenCalledTimes(4);
  expect(f.send).toHaveBeenCalledTimes(1);
  await f.observe(f.post(5));
  expect(f.rest.post).toHaveBeenCalledTimes(2);
  expect(f.rest.post.mock.calls[1]?.[1]?.body).toMatchObject({
    nonce: "spam:" + f.post(4).id,
    enforce_nonce: true,
  });
  expect(f.rest.delete).toHaveBeenCalledTimes(5);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("a large review alert stays within Discord's message limit", async () => {
  const f = fixture();
  await f.run(Array.from({ length: 75 }, (_, index) => f.post(index, { attachments: picture })));
  const body = f.rest.patch.mock.calls.at(-1)?.[1]?.body;
  expect(body).toMatchObject({ content: expect.stringContaining("60 more channels") });
  expect(JSON.stringify(body).length).toBeLessThan(2_000);
});

describe("rolling windows", () => {
  afterEach(() => setSystemTime());

  test("a lost alert acknowledgement cannot trigger a late second send", async () => {
    const f = fixture();
    const start = Date.now();
    setSystemTime(start);
    f.rest.post.mockRejectedValueOnce(new Error("lost"));
    await f.run(f.four());
    setSystemTime(start + 90_001);
    await f.observe(f.post(5));
    expect(f.rest.post).toHaveBeenCalledTimes(1);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  test("a new run gets its own alert and DM even if the author kept talking", async () => {
    const f = fixture();
    const start = Date.now();
    setSystemTime(start);
    await f.run(f.four());
    setSystemTime(start + 100_000);
    await f.observe(f.post(5, { content: "new message" }));
    setSystemTime(start + 120_001);
    await f.run([6, 7, 8].map((index) => f.post(index, { content: "new message" })));
    expect(f.rest.post).toHaveBeenCalledTimes(2);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.rest.delete).toHaveBeenCalledTimes(8);
  });

  test("a stalled read cannot trigger deletion after the window expires", async () => {
    const f = fixture();
    const start = Date.now();
    setSystemTime(start);
    f.rest.get.mockImplementationOnce(async (route) => {
      setSystemTime(start + 120_001);
      return f.live.get(route);
    });
    await f.run(f.four());
    expect(f.rest.delete).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
});
