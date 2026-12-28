/** @fileoverview Verify the guild replacement body before it can reach Discord. */
import { expect, mock, test } from "bun:test";

import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { InvalidInput, UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";

import { registerCommands } from "./register-commands.ts";

const required = {
  CONFIRM_COMMAND_GUILD: DISCORD_GUILD_ID,
  DISCORD_BOT_CLIENT_ID: "1418162647005790344",
  DISCORD_BOT_TOKEN: "test-bot-token",
};
const origin = "https://badges.example.com";
const settings = { ...required, BADGES_URL: origin };
const ready = {
  version: 2,
  workshop: true,
  channelId: "1418162647005790342",
  guildId: DISCORD_GUILD_ID,
};
const defaults = ["ping", "privacy", "hack-night", "image-drop", "phack"];

function fixture(response = Response.json(ready)) {
  const request = mock(async (_url: URL, _options: RequestInit) => response);
  const write = mock(async (..._args: Parameters<Parameters<typeof registerCommands>[2]>) => {});
  const commands = () => write.mock.calls[0]?.[2];
  const names = () => commands()?.map((command) => command.name);
  return { request, write, names, commands };
}

test("an absent service omits /badge without touching the network for discovery", async () => {
  for (const env of [required, { ...required, BADGES_URL: "", BADGES_CHANNEL_ID: "" }]) {
    const { request, write, names } = fixture();
    expect(await registerCommands(env, request, write)).toEqual(Result.ok(defaults.length));
    expect(request).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(defaults);
  }
});

test("a public capability check enables only the tested artwork command", async () => {
  const { request, write, names, commands } = fixture();
  const env = { ...settings, BADGES_URL: origin + "/", BADGES_CHANNEL_ID: "" };
  expect(await registerCommands(env, request, write)).toEqual(Result.ok(defaults.length + 1));
  expect(request).toHaveBeenCalledTimes(1);
  const [url, options] = request.mock.calls[0] ?? [];
  expect(url?.href).toBe(origin + "/badges/ready");
  expect(options).toEqual({
    method: "GET",
    signal: expect.any(AbortSignal),
    cache: "no-store",
    redirect: "error",
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]?.slice(0, 2)).toEqual([
    required.DISCORD_BOT_TOKEN,
    required.DISCORD_BOT_CLIENT_ID,
  ]);
  expect(names()?.filter((name) => name !== "badge")).toEqual(defaults);
  expect(commands()?.find((command) => command.name === "badge")?.options).toMatchObject([
    { name: "badge", required: true },
    { name: "stamp", required: false },
  ]);
});

test("a configured channel must match the service and the other command builders stay intact", async () => {
  const channelId = "1418162647005790345";
  const { request, write, names } = fixture(Response.json({ ...ready, channelId }));
  const env = { ...settings, BADGES_CHANNEL_ID: channelId, REGISTER_COMMIT_OVERFLOW: "true" };
  expect(await registerCommands(env, request, write)).toEqual(Result.ok(defaults.length + 2));
  expect(names()).toEqual(["ping", "badge", "commit-overflow", ...defaults.slice(1)]);
});

test.each([
  { CONFIRM_COMMAND_GUILD: "" },
  { CONFIRM_COMMAND_GUILD: "1418162647005790342" },
  { DISCORD_BOT_CLIENT_ID: "" },
  { DISCORD_BOT_TOKEN: "" },
  { BADGES_URL: "http://badges.example.com" },
  { BADGES_URL: "https://user:secret@badges.example.com" },
  { BADGES_URL: origin + "/preview" },
  { BADGES_CHANNEL_ID: "wrong" },
])("rejects unsafe configuration before any request %j", async (invalid) => {
  const { request, write } = fixture();
  const result = await registerCommands({ ...settings, ...invalid }, request, write);
  expect(Result.isError(result) && InvalidInput.is(result.error)).toBe(true);
  expect(request).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test("incompatible, unhealthy or malformed service replies leave the guild untouched", async () => {
  for (const response of [
    Response.json({ ...ready, channelId: required.DISCORD_BOT_CLIENT_ID }),
    Response.json({ ...ready, guildId: required.DISCORD_BOT_CLIENT_ID }),
    Response.json({ ...ready, version: 1 }),
    Response.json({ ...ready, workshop: false }),
    Response.json(ready, { status: 503 }),
    new Response("not JSON"),
  ]) {
    const { request, write } = fixture(response);
    const result = await registerCommands(settings, request, write);
    expect(Result.isError(result) && UpstreamError.is(result.error)).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  }
});

test("a transport failure aborts the replacement without echoing the error body", async () => {
  const { request, write } = fixture();
  request.mockRejectedValue(new Error(required.DISCORD_BOT_TOKEN));
  const result = await registerCommands(settings, request, write);
  expect(Result.isError(result) && UpstreamError.is(result.error)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(required.DISCORD_BOT_TOKEN);
  expect(write).not.toHaveBeenCalled();
});

test("a failed replacement leaves Discord credentials out of the error", async () => {
  const { request, write } = fixture();
  write.mockRejectedValue(new Error(required.DISCORD_BOT_TOKEN));
  const result = await registerCommands(settings, request, write);
  expect(Result.isError(result) && UpstreamError.is(result.error)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(required.DISCORD_BOT_TOKEN);
  expect(write).toHaveBeenCalledTimes(1);
});
