/** @fileoverview Archive only explicitly enrolled photo threads from the assigned room. */
import { expect, test } from "bun:test";

import { Result } from "better-result";
import { ChannelType } from "discord.js";

import { guildId } from "../../shared/discord-members.ts";
import { hackNightDrop } from "../integrations/image-drop.ts";
import { dropForMessage } from "./image-drops.ts";

const bot = "bot";
const parent = "parent";
const createdAt = new Date("2026-08-29T00:30:00.000Z");
const thread = {
  type: ChannelType.PublicThread,
  parentId: parent,
  ownerId: bot,
  name: "Hack Night Images - 08/28",
  createdAt,
};
const message = { guildId, channelId: "thread", channel: thread };

test("only explicitly enrolled public photo threads owned by this bot can publish", async () => {
  const calls: string[] = [];
  const drop = hackNightDrop(createdAt);
  const store = {
    get: async (id: string) => {
      calls.push(id);
      return Result.ok(drop);
    },
  };
  for (const candidate of [
    { ...message, guildId: "other" },
    { ...message, channel: { ...thread, ownerId: "other" } },
    { ...message, channel: { ...thread, parentId: "other" } },
    { ...message, channel: { ...thread, type: ChannelType.PrivateThread } },
  ])
    expect(await dropForMessage(store, candidate, parent, bot, "upload")).toMatchObject({
      status: "ok",
      value: undefined,
    });
  expect(calls).toEqual([]);
  expect(await dropForMessage(store, message, parent, bot, "upload")).toMatchObject({
    status: "ok",
    value: drop,
  });
  expect(calls).toEqual(["thread"]);
});

test("an expired or rehearsal thread cannot start exporting photos after a policy change", async () => {
  const store = { get: async () => Result.ok(undefined) };
  expect(await dropForMessage(store, message, parent, bot, "upload")).toMatchObject({
    status: "ok",
    value: undefined,
  });
  expect(await dropForMessage(store, message, parent, bot, "remove")).toMatchObject({
    status: "ok",
    value: { batchId: "hack-night-2026-08-28" },
  });
  const renamed = { ...message, channel: { ...thread, name: "Hack Night Images - 09/04" } };
  expect(await dropForMessage(store, renamed, parent, bot, "remove")).toMatchObject({
    status: "ok",
    value: undefined,
  });
});
