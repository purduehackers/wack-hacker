/** @fileoverview Rehearse the weekend with one fake Discord client and no credentials. */
import { expect, test } from "bun:test";

import { panic, Result } from "better-result";
import { ChannelType, Client, MessageType, type MessageCreateOptions } from "discord.js";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import type { HackNightSettings } from "../hack.ts";
import { hackNightDrop, type ImageDrop } from "../integrations/image-drop.ts";
import { fridayOfWeek } from "../utils/dates.ts";
import { photoThreadName } from "./hack-night-channel.ts";
import { hackNightCleanup } from "./hack-night-cleanup.ts";
import { hackNightCountdown } from "./hack-night-countdown.ts";
import { hackNightPhotographyThread } from "./hack-night-photography-thread.ts";

const channelId = "100000000000000001";
const threadId = "100000000000000002";
const botId = "100000000000000003";
const pingRoleId = "100000000000000004";
const authorId = "100000000000000005";
const renew = async () => true;

function settings(archive = true): HackNightSettings {
  return {
    channelId,
    restricted: !archive,
    pingRoleId,
    sync: false,
    rsvpEventIds: [],
    archive,
    renew,
    canArchive: async () => archive,
  };
}

function media(day: Date, writes: string[]) {
  const stored = { ...hackNightDrop(day) };
  const drops = {
    set: async (id: string, value: ImageDrop) => {
      expect(id).toBe(threadId);
      expect(value.source).toBe(stored.source);
      writes.push("store");
      return Result.ok(undefined);
    },
    get: async () => Result.ok(stored),
  };
  const cms = {
    async listImages() {
      writes.push("list");
      return Result.ok([
        {
          id: 1,
          discordUserId: authorId,
          discordMessageId: threadId,
          filename: "pic.jpg",
          uploadedAt: day.toISOString(),
          url: "https://example.org/pic.jpg",
        },
      ]);
    },
  };
  return { drops, stored, cms };
}

function fixture() {
  const client = new Client<true>({ intents: [] });
  const day = fridayOfWeek(new Date());
  const writes: string[] = [];
  const sends: MessageCreateOptions[] = [];
  const edits: string[] = [];
  const thread = {
    id: threadId,
    guildId: DISCORD_GUILD_ID,
    ownerId: botId,
    parentId: channelId,
    name: photoThreadName(day),
    type: ChannelType.PublicThread,
    locked: false,
    archived: true,
    async send(payload: MessageCreateOptions) {
      sends.push(payload);
      writes.push("ping");
    },
    async edit(payload: { archived: boolean; locked: boolean }) {
      expect(payload).toEqual({ archived: true, locked: true });
      Object.assign(thread, payload);
      writes.push("archive");
    },
  };
  const message = {
    id: threadId,
    author: { id: botId },
    channelId,
    createdAt: day,
    hasThread: true,
    async pin() {
      writes.push("pin");
    },
    async startThread() {
      writes.push("thread");
      return thread;
    },
    async edit(text: string) {
      edits.push(text);
    },
  };
  const notice = (id: string) => ({
    channelId,
    type: MessageType.ChannelPinnedMessage,
    author: message.author,
    reference: { channelId, messageId: id },
    async delete() {
      writes.push("delete " + id);
    },
  });
  const room = {
    id: channelId,
    guildId: DISCORD_GUILD_ID,
    type: ChannelType.GuildText,
    async send(payload: MessageCreateOptions) {
      writes.push("send");
      sends.push(payload);
      return message;
    },
    messages: {
      async fetch() {
        return [notice("unrelated"), notice(threadId)];
      },
      async fetchPins() {
        return { items: [{ message }] };
      },
    },
  };
  Object.assign(client, { user: { id: botId } });
  Object.assign(client.channels, {
    fetch: async (id: string) => (id === channelId ? room : thread),
  });
  Object.assign(client.rest, { get: async () => ({}) });
  return {
    client,
    room,
    thread,
    message,
    ...media(day, writes),
    sends,
    edits,
    writes,
    async [Symbol.asyncDispose]() {
      await client.destroy();
    },
  };
}

test("Friday saves the batch before the approved role ping and removes only the matching pin notice", async () => {
  await using box = fixture();
  const schedule = hackNightPhotographyThread({ ...settings(), drops: box.drops });
  expect(schedule.cron).toBe("0 20 * * 5");
  expect(await schedule.run({ client: box.client, renew })).toMatchObject({ status: "ok" });
  expect(box.writes).toEqual(["send", "pin", "delete " + threadId, "thread", "store", "ping"]);
  expect(box.sends[1]?.allowedMentions).toEqual({ parse: [], roles: [pingRoleId] });
});

test("private rehearsal posts no role ping, uploads or leaderboard", async () => {
  await using box = fixture();
  const options = { ...settings(false), drops: box.drops, cms: box.cms };
  const run = { client: box.client, renew };
  expect((await hackNightPhotographyThread(options).run(run)).status).toBe("ok");
  expect((await hackNightCleanup(options).run(run)).status).toBe("ok");
  expect(box.writes).toEqual(["send", "pin", "delete " + threadId, "thread", "archive"]);
  expect(box.sends[0]?.content).toContain("Photos stay in Discord");
});

test("Friday stops immediately after the lease is lost and rejects other destinations", async () => {
  await using box = fixture();
  const schedule = hackNightPhotographyThread({ ...settings(), drops: box.drops });
  box.room.id = "other";
  expect((await schedule.run({ client: box.client, renew })).status).toBe("error");
  box.room.id = channelId;
  box.room.guildId = "other";
  expect((await schedule.run({ client: box.client, renew })).status).toBe("error");
  expect(box.writes).toEqual([]);
  box.room.guildId = DISCORD_GUILD_ID;
  expect(
    (await schedule.run({ client: box.client, renew: async () => !box.writes.length })).status,
  ).toBe("error");
  expect(box.writes).toEqual(["send"]);
});

test("Sunday resolves an archived thread from its pin and acknowledges the photographers once", async () => {
  await using box = fixture();
  const schedule = hackNightCleanup({ ...settings(), drops: box.drops, cms: box.cms });
  expect(schedule.cron).toBe("0 18 * * 0");
  for (let attempt = 0; attempt < 2; attempt += 1)
    expect((await schedule.run({ client: box.client, renew })).status).toBe("ok");
  expect(box.writes).toEqual(["list", "send", "archive"]);
  expect(box.sends[0]?.allowedMentions).toEqual({ parse: [] });
  expect(box.sends[0]?.content).toContain("<@" + authorId + ">");
});

test("Sunday rejects another room, thread owner, date, batch or revoked audience", async () => {
  await using box = fixture();
  const run = { client: box.client, renew };
  const options = { ...settings(), drops: box.drops, cms: box.cms };
  const schedule = hackNightCleanup(options);
  box.thread.parentId = "other";
  await schedule.run(run);
  box.thread.parentId = channelId;
  box.thread.ownerId = "other";
  await schedule.run(run);
  box.thread.ownerId = botId;
  const name = box.thread.name;
  box.thread.name = "Hack Night Images - 00/00";
  await schedule.run(run);
  box.thread.name = name;
  const batch = box.stored.batchId;
  box.stored.batchId = "unrelated";
  expect((await schedule.run(run)).status).toBe("error");
  expect(box.writes).toEqual([]);
  box.stored.batchId = batch;
  expect((await hackNightCleanup({ ...options, renew: async () => false }).run(run)).status).toBe(
    "error",
  );
  expect(box.writes).toEqual(["list"]);
});

function atTime(instant: string) {
  let ms = Date.parse(instant);
  return {
    now: () => new Date(ms),
    sleep: async (duration: number) => {
      ms += duration;
    },
  };
}

for (const friday of ["2027-01-02T04:58:00Z", "2027-07-03T03:58:00Z"])
  test("the Lightning countdown reaches Indiana midnight from " + friday, async () => {
    await using box = fixture();
    const clock = atTime(friday);
    const countdown = hackNightCountdown(settings(), clock);
    expect(countdown.cron).toBe("58 23 * * 5");
    expect((await countdown.run({ client: box.client, renew })).status).toBe("ok");
    expect(box.edits).toHaveLength(17);
    expect(box.edits.at(-1)).toContain("0~0~0|0");
    expect(clock.now().getTime() - Date.parse(friday)).toBe(120_000);
    expect(box.writes).toEqual(["send"]);
  });

test("a countdown that loses its lease after a charge cannot make another edit", async () => {
  await using box = fixture();
  const schedule = hackNightCountdown(settings(), atTime("2027-01-02T04:58:00Z"));
  expect(
    (await schedule.run({ client: box.client, renew: async () => !box.edits.length })).status,
  ).toBe("error");
  expect(box.edits).toHaveLength(1);
});

test("a late Friday tick cannot start the next day's countdown", async () => {
  await using box = fixture();
  const schedule = hackNightCountdown(settings(), atTime("2027-01-02T05:00:00Z"));
  expect((await schedule.run({ client: box.client, renew })).status).toBe("ok");
  expect(box.writes).toEqual([]);
});

test("a missed midnight acknowledgement cannot confirm a completed countdown", async () => {
  await using box = fixture();
  box.message.edit = async (text: string) => {
    box.edits.push(text);
    if (box.edits.length === 17) return panic("Simulate a lost acknowledgement");
  };
  const schedule = hackNightCountdown(settings(), atTime("2027-01-02T04:58:00Z"));
  expect((await schedule.run({ client: box.client, renew })).status).toBe("error");
  expect(box.edits).toHaveLength(17);
  expect(box.writes).toEqual(["send"]);
});
