import { expect, spyOn, test } from "bun:test";

import { REST } from "@discordjs/rest";
import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { Result } from "better-result";
import { ChannelType, Routes } from "discord-api-types/v10";

import { archivedThreadPages } from "../../agent/subagents/discord/lib/archived-threads.ts";
import { guildThread } from "../../agent/subagents/discord/lib/channels.ts";

const parentId = "100000000000000083";
const thread = {
  id: "100000000000000082",
  type: ChannelType.PublicThread,
  guild_id: DISCORD_GUILD_ID,
  parent_id: parentId,
  thread_metadata: {
    archived: true,
    archive_timestamp: "2026-12-01T00:00:00.000000+00:00",
    auto_archive_duration: 1440,
  },
};

test("the thread write guard only accepts the requested thread in the managed guild", async () => {
  const rest = new REST();
  const get = spyOn(rest, "get").mockResolvedValue(thread);
  expect(Result.isOk(await guildThread(rest, thread.id))).toBe(true);
  for (const target of [
    { ...thread, type: ChannelType.GuildText },
    { ...thread, guild_id: "100000000000000084" },
    { ...thread, id: "100000000000000085" },
  ]) {
    get.mockResolvedValue(target);
    expect(Result.isError(await guildThread(rest, thread.id))).toBe(true);
  }
});

test("joined archives distinguish adjacent snowflakes beyond the safe integer range", async () => {
  const rest = new REST();
  const previous = { ...thread, id: "100000000000000081" };
  const get = spyOn(rest, "get")
    .mockResolvedValueOnce({ threads: [thread], has_more: true })
    .mockResolvedValueOnce({ threads: [previous], has_more: true })
    .mockResolvedValue({ threads: [], has_more: false });
  const route = Routes.channelJoinedArchivedThreads(parentId);
  const result = await archivedThreadPages(rest, route, "joined", "thread-snowflake");
  expect(result).toMatchObject({ status: "ok", value: [thread, previous] });
  expect(get.mock.calls.map(([, options]) => options?.query?.get("before") ?? undefined)).toEqual([
    undefined,
    thread.id,
    previous.id,
  ]);
});

test("public archives use the timestamp and stop if the cursor repeats", async () => {
  const rest = new REST();
  const get = spyOn(rest, "get").mockResolvedValue({ threads: [thread], has_more: true });
  const route = Routes.channelThreads(parentId, "public");
  const result = await archivedThreadPages(rest, route, "public", "archive-timestamp");
  expect(result).toMatchObject({ status: "error", error: { status: 502 } });
  expect(get).toHaveBeenCalledTimes(2);
  expect(get.mock.calls[1]?.[1]?.query?.get("before")).toBe(
    thread.thread_metadata.archive_timestamp,
  );
});

test.each([
  { name: "empty page with more results", threads: [], has_more: true },
  { name: "non-boolean flag", threads: [thread], has_more: "false" },
  { name: "missing cursor", threads: [{ ...thread, thread_metadata: undefined }], has_more: true },
  { name: "malformed ID", threads: [{ ...thread, id: "invalid" }], has_more: false },
])("rejects invalid archive data ($name) before another request", async ({ threads, has_more }) => {
  const rest = new REST();
  const get = spyOn(rest, "get").mockResolvedValue({ threads, has_more });
  const route = Routes.channelThreads(parentId, "private");
  const result = await archivedThreadPages(rest, route, "private", "archive-timestamp");
  expect(Result.isError(result)).toBe(true);
  expect(get).toHaveBeenCalledTimes(1);
});
