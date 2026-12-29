/** @fileoverview A retry after a lost response must inspect the guild before it writes again. */
import { expect, test } from "bun:test";

import { Result } from "better-result";
import { type REST, Routes } from "discord.js";
import { z } from "zod";

import { registerCommands } from "../../community/register-commands.ts";
import { guildId } from "../../shared/discord-members.ts";

const devver = "1587315053214965762";
const main = "1115068381649961060";
const unrelated = "100000000000000000";
const environment = { DISCORD_BOT_CLIENT_ID: devver, DISCORD_BOT_TOKEN: "devver-fixture" };
const endpoint = Routes.applicationGuildCommands(devver, guildId);
const body = z.looseObject({ name: z.string(), type: z.int(), description: z.string() });
const existing = {
  id: unrelated,
  application_id: devver,
  guild_id: guildId,
  name: "other",
  type: 1,
  description: "Preserve this definition",
};
const names = ["ping", "badge", "commit-overflow", "privacy", "hack-night", "image-drop", "phack"];

function fixture(application = devver) {
  const target = Routes.applicationGuildCommands(application, guildId);
  const other = { ...existing, application_id: application };
  const entries = new Map<string, z.output<typeof body> & { id: string }>([[unrelated, other]]);
  const writes: string[] = [];
  const reads: string[] = [];
  const overrides = new Map<string, unknown>();
  const api: Pick<REST, "get" | "patch" | "post"> = {
    async get(path) {
      reads.push(path);
      if (overrides.has(path)) return overrides.get(path);
      if (path === Routes.currentApplication()) return { id: application };
      if (path === Routes.user()) return { id: application, bot: true };
      if (path === Routes.guild(guildId)) return { id: guildId };
      if (path === target) {
        const decoded = await Result.tryPromise(() => Response.json([...entries.values()]).json());
        return decoded.unwrapOr(false);
      }
      return {};
    },
    async post(path, request) {
      writes.push(path);
      const command = body.safeParse(request?.body).data;
      if (!command || path !== target) return {};
      const id = "1" + String(entries.size).padStart(17, "0");
      const registered = { ...other, ...command, id };
      entries.set(id, registered);
      return overrides.get("create") ?? registered;
    },
    async patch(path, request) {
      writes.push(path);
      const id = path.split("/").at(-1);
      const prior = id && entries.get(id);
      const update = z.looseObject({ description: z.string() }).safeParse(request?.body).data;
      if (!prior || !update || path !== target + "/" + id) return {};
      const registered = { ...prior, ...update };
      entries.set(id, registered);
      return overrides.get("edit") ?? registered;
    },
  };
  const connect = () => api;
  return {
    connect,
    entries,
    overrides,
    reads,
    writes,
    run: () => registerCommands(["--apply"], environment, connect),
  };
}

test("registration defaults to validating all seven builders without credentials or a request", async () => {
  const box = fixture();
  const result = await registerCommands([], {}, box.connect);
  expect(result).toEqual(Result.ok({ names, changed: [] }));
  for (const args of [["apply"], ["--apply", "--other"]])
    expect(Result.isError(await registerCommands(args, environment, box.connect))).toBe(true);
  for (const invalid of [
    { DISCORD_BOT_CLIENT_ID: "bad" },
    { DISCORD_BOT_CLIENT_ID: unrelated },
    { DISCORD_BOT_CLIENT_ID: main },
    { DISCORD_BOT_TOKEN: "" },
    { DISCORD_GUILD_ID: unrelated },
    { CONFIRM_COMMAND_GUILD: unrelated },
  ])
    expect(
      Result.isError(
        await registerCommands(["--apply"], { ...environment, ...invalid }, box.connect),
      ),
    ).toBe(true);
  expect(box.reads).toEqual([]);
  expect(box.writes).toEqual([]);
});

test("a wrong identity or an ambiguous list prevents every guild write", async () => {
  for (const [path, replacement] of [
    [Routes.currentApplication(), { id: unrelated }],
    [Routes.user(), { id: devver, bot: false }],
    [Routes.guild(guildId), { id: unrelated }],
    [endpoint, [{ ...existing, application_id: unrelated }]],
    [endpoint, [{ ...existing, guild_id: unrelated }]],
    [endpoint, [existing, { ...existing, name: "second" }]],
    [endpoint, [existing, { ...existing, id: "100000000000000001" }]],
  ] as const) {
    const box = fixture();
    box.overrides.set(path, replacement);
    expect(Result.isError(await box.run())).toBe(true);
    expect(box.writes).toEqual([]);
  }
});

test("edit only changed commands and preserve commands owned by other workflows", async () => {
  const box = fixture();
  expect(await box.run()).toEqual(Result.ok({ names, changed: names }));
  expect(box.writes).toEqual(Array.from({ length: 7 }, () => endpoint));
  box.writes.length = 0;
  expect(await box.run()).toEqual(Result.ok({ names, changed: [] }));
  expect(box.writes).toHaveLength(0);
  const phack = [...box.entries.values()].find((entry) => entry.name === "phack");
  if (!phack) return expect(phack).toBeDefined();
  phack.options = [];
  expect(await box.run()).toEqual(Result.ok({ names, changed: ["phack"] }));
  expect(box.writes).toEqual([endpoint + "/" + phack.id]);
  expect(box.entries.get(unrelated)).toEqual(existing);
  expect(box.entries.size).toBe(8);
});

test("an existing identifier cannot verify a newly registered command", async () => {
  const box = fixture();
  box.overrides.set("create", { ...existing, name: "ping", description: "Health check" });
  expect(Result.isError(await box.run())).toBe(true);
  expect(box.writes).toHaveLength(1);
});

test("nested avatar bounds and project message lengths participate in the registration diff", async () => {
  const box = fixture();
  expect(await box.run()).toEqual(Result.ok({ names, changed: names }));
  const field = z.looseObject({ name: z.string() });
  const options = z.array(field.extend({ options: z.array(field).optional() }));
  for (const [sub, option, bound] of [
    ["avatar", "x", "min_value"],
    ["avatar", "rotation", "max_value"],
    ["save", "message", "min_length"],
    ["unsave", "message", "max_length"],
  ] as const) {
    const command = [...box.entries.values()].find((item) => item.name === "commit-overflow");
    if (!command) return expect(command).toBeDefined();
    const nested = options.safeParse(command.options).data;
    const target = nested
      ?.find((item) => item.name === sub)
      ?.options?.find((item) => item.name === option);
    if (!target) return expect(target).toBeDefined();
    target[bound] = 0;
    command.options = nested;
    expect(await box.run()).toEqual(Result.ok({ names, changed: ["commit-overflow"] }));
    expect(await box.run()).toEqual(Result.ok({ names, changed: [] }));
  }
});

test("stop on a mismatched receipt and recover without repeating the accepted write", async () => {
  const box = fixture();
  box.overrides.set("create", { ...existing, id: unrelated, guild_id: unrelated });
  expect(Result.isError(await box.run())).toBe(true);
  expect(box.writes).toHaveLength(1);
  box.overrides.clear();
  expect(await box.run()).toEqual(Result.ok({ names, changed: names.slice(1) }));
  expect(box.writes).toHaveLength(7);
  const first = [...box.entries.values()].find((entry) => entry.name === "ping");
  if (!first) return expect(first).toBeDefined();
  first.description = "Stale";
  box.overrides.set("edit", { ...first, id: unrelated, description: "Health check" });
  expect(Result.isError(await box.run())).toBe(true);
  expect(box.writes).toHaveLength(8);
});

test("production registration requires explicit flags and Wack Hacker's own credentials", async () => {
  const box = fixture(main);
  const target = { ...environment, DISCORD_BOT_CLIENT_ID: main };
  const flags = ["--apply", "--production"];
  for (const invalid of [
    ["--apply"],
    ["--production"],
    [...flags, "--production"],
    ["--apply", "--apply"],
  ])
    expect(Result.isError(await registerCommands(invalid, target, box.connect))).toBe(true);
  expect(Result.isError(await registerCommands(flags, environment, box.connect))).toBe(true);
  expect(box.reads).toEqual([]);
  expect(box.writes).toEqual([]);
  box.overrides.set(Routes.currentApplication(), { id: devver });
  expect(Result.isError(await registerCommands(flags, target, box.connect))).toBe(true);
  expect(box.writes).toEqual([]);
  box.overrides.clear();
  expect(await registerCommands(flags, target, box.connect)).toEqual(
    Result.ok({ names, changed: names }),
  );
  expect(box.writes).toEqual(
    Array.from({ length: 7 }, () => Routes.applicationGuildCommands(main, guildId)),
  );
  expect(await registerCommands(flags, target, box.connect)).toEqual(
    Result.ok({ names, changed: [] }),
  );
  expect(box.entries.get(unrelated)).toEqual({ ...existing, application_id: main });
  expect(box.writes).toHaveLength(7);
});
