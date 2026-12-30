/** @fileoverview Exercise Eve's lifecycle and workflow effects together with an offline libSQL store. */

import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

import { createClient, type Client } from "@libsql/client";
import { panic, Result } from "better-result";
import { SandboxSessionGoneError, type SandboxSessionContext } from "eve/sandbox/provider";

import { executeGrepSearch } from "../../../../node_modules/eve/dist/src/sandbox/runtime/grep-search.js";
import { createConnectionSession } from "../../../../node_modules/eve/dist/src/sandbox/runtime/session.js";
import { runOperation } from "../../agent/lib/sandbox/effects.ts";
import { hash } from "../../agent/lib/sandbox/operation.ts";
import { durableBashImplementation } from "../../agent/lib/sandbox/provider.ts";
import { WorkspaceStore } from "../../agent/lib/sandbox/store.ts";
import { discordAuth } from "../../lib/access.ts";
import { wireNull } from "../../lib/wire.ts";
import { organizer, pilot, usePolicyFixture } from "../policy-fixture.ts";

usePolicyFixture();

const clients: Client[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

function session(id = "session-1"): SandboxSessionContext {
  return {
    session: {
      id,
      auth: { current: organizer, initiator: organizer },
      turn: { id: "turn-1", sequence: 1 },
    },
    kind: "session",
    storagePath: "/unused",
    resolveProjectPath: () => panic("Host workspace access"),
  };
}

function tool(callId: string, toolName = "bash") {
  return {
    session: session().session,
    callId,
    toolName,
    abortSignal: new AbortController().signal,
  };
}

function checked<T, E>(result: Result<T, E>): T {
  return Result.isOk(result) ? result.value : panic("Cannot set up workspace", result.error);
}

const path = "/workspace/seed.txt";
const seed = { path, content: Buffer.from("seed") };

async function fixture() {
  const client = createClient({ url: "file::memory:" });
  clients.push(client);
  const sql = await Bun.file(
    join(import.meta.dir, "../../../../migrations/0002_workspace_receipts.sql"),
  ).text();
  await client.executeMultiple(sql);
  const store = new WorkspaceStore(client);
  const provider = durableBashImplementation(() => store);
  const artifact = await provider.prepare({
    files: { list: async () => [], read: async () => new Uint8Array(), readText: async () => "" },
    isEmpty: false,
    log: () => {},
    populate: async (connection) => connection.writeFiles({ files: [seed] }),
    resourcesDirectory: async () => undefined,
    storagePath: "/unused",
    resolveProjectPath: () => panic("Host workspace access"),
    templateKey: () => "seed",
  });
  const { state, connection } = await provider.start(session(), undefined, artifact);
  const pin = async () => checked(await store.reference(state.scope));
  return { artifact, provider, store, connection, state, pin };
}

const options = { env: {}, workingDirectory: "/workspace" };

test("Eve reads files and searches both workspace and file paths without mutating state", async () => {
  const { connection, pin } = await fixture();
  const before = await pin();
  const sdk = createConnectionSession(connection);
  expect(await sdk.readTextFile({ path: "seed.txt" })).toBe("seed");
  expect(await executeGrepSearch({ pattern: "seed" }, sdk)).toMatchObject({
    content: path,
    matchCount: 1,
  });
  expect(
    await executeGrepSearch({ pattern: "seed", path, outputMode: "content" }, sdk),
  ).toMatchObject({ content: path + ":1:seed", matchCount: 1 });
  expect(await pin()).toEqual(before);
});

test("prepared files survive stop and resume, raw commands cannot publish changes", async () => {
  const { connection, provider, state, artifact } = await fixture();
  const read = await connection.spawn({ ...options, command: "cat seed.txt" });
  expect(await read.wait()).toEqual({ exitCode: 0 });
  expect(await new Response(read.stdout).text()).toBe("seed");
  const edit = await connection.spawn({ ...options, command: "echo changed >seed.txt" });
  await expect(edit.wait()).rejects.toThrow();
  await expect(connection.writeFiles({ files: [seed] })).rejects.toThrow();
  await expect(connection.removePath({ path })).rejects.toThrow();
  await connection.stop();
  await expect(connection.readFile({ path })).rejects.toThrow();
  const other = discordAuth({ ...pilot, owner: "100000000000000099" });
  const foreign = session("other");
  await expect(
    provider.resume(
      { ...foreign, session: { ...foreign.session, auth: { current: other, initiator: other } } },
      artifact,
      state,
    ),
  ).rejects.toThrow();
  const resumed = await provider.resume(session(), artifact, state);
  expect(await resumed.readFile({ path })).toEqual(new Uint8Array(seed.content));
});

test("Eve can stage immutable attachments and skills without bypassing the workflow", async () => {
  const { connection, store, pin } = await fixture();
  const content = Buffer.from("test");
  const file = {
    path: "/workspace/.eve/attachments/" + hash(content).slice(0, 16) + "/notes.md",
    content,
  };
  const skill = "/home/wack/.agents/skills/example";
  const instruction = { path: skill + "/SKILL.md", content };
  await connection.writeFiles({ files: [file, instruction] });
  const reference = await pin();
  await connection.writeFiles({ files: [file] });
  expect(await pin()).toEqual(reference);
  await expect(
    connection.writeFiles({ files: [{ path: file.path, content: seed.content }] }),
  ).rejects.toThrow();
  for (const target of [file, instruction]) {
    const result = await runOperation(
      store,
      reference,
      { tool: "bash", input: { command: "rm " + target.path } },
      tool("remove"),
      "run",
    );
    expect(Result.isError(result)).toBe(true);
    expect(await connection.readFile({ path: target.path })).toEqual(new Uint8Array(content));
  }
  await connection.removePath({ path: skill, recursive: true });
  expect(await connection.readFile({ path: instruction.path })).toBe(wireNull);
});

test("session deletion preserves personal files and workspace deletion fences late calls", async () => {
  const { connection, provider, state, artifact, store, pin } = await fixture();
  const reference = await pin();
  await provider.onSessionEnd(session(), state, { reason: "deleted" });
  expect((await provider.start(session("other"), undefined, artifact)).state).toEqual(state);
  expect((await store.delete(state.scope, state.generation, false)).isOk()).toBe(true);
  await expect(provider.resume(session(), artifact, state)).rejects.toBeInstanceOf(
    SandboxSessionGoneError,
  );
  const next = await provider.start(session(), undefined, artifact);
  expect(next.state.generation).not.toBe(state.generation);
  await provider.onSessionEnd(session(), state, { reason: "completed" });
  const late = await runOperation(
    store,
    reference,
    { tool: "bash", input: { command: "rm seed.txt" } },
    tool("late"),
    "old",
  );
  expect(Result.isError(late)).toBe(true);
  await expect(connection.readFile({ path })).rejects.toThrow();
  expect(await next.connection.readFile({ path })).toEqual(new Uint8Array(seed.content));
  await provider.onSessionEnd(session(), wireNull, { reason: "expired" });
  await provider.onSessionEnd(session(), next.state, { reason: "expired" });
  expect((await provider.start(session("other"), undefined, artifact)).state).toEqual(next.state);
});

test("append replays the recorded result after later edits or reconnect, with no second append", async () => {
  const { connection, provider, state, artifact, store, pin } = await fixture();
  const reference = await pin();
  const action = {
    tool: "bash" as const,
    input: { command: "printf A >> seed.txt && cat seed.txt" },
  };
  const result = checked(await runOperation(store, reference, action, tool("A"), "run"));
  expect(result).toEqual({ exitCode: 0, stdout: "seedA", stderr: "" });
  const second = { tool: "bash" as const, input: { command: "printf B >> seed.txt" } };
  expect(Result.isError(await runOperation(store, reference, second, tool("B"), "run"))).toBe(true);
  checked(await runOperation(store, await pin(), second, tool("B"), "run"));
  await connection.stop();
  const resumed = await provider.resume(session(), artifact, state);
  expect(checked(await runOperation(store, reference, action, tool("A"), "run"))).toEqual(result);
  expect(Result.isError(await runOperation(store, reference, action, tool("A"), "other"))).toBe(
    true,
  );
  expect(Result.isError(await runOperation(store, reference, second, tool("A"), "run"))).toBe(true);
  expect(await resumed.readFile({ path })).toEqual(new TextEncoder().encode("seedAB"));
});

test("replacement checks the old digest, including creation, and records the new one", async () => {
  const { connection, store, pin } = await fixture();
  const reference = await pin();
  const run = (expectedSha256: string, filePath = path) =>
    runOperation(
      store,
      reference,
      { tool: "write_file", input: { filePath, content: "new", expectedSha256 } },
      tool("replace", "write_file"),
      "run",
    );
  expect(Result.isError(await run("missing"))).toBe(true);
  expect(Result.isError(await run(hash("different")))).toBe(true);
  expect(await connection.readFile({ path })).toEqual(new Uint8Array(seed.content));
  expect(checked(await run("missing", "$HOME/notes.txt"))).toEqual({
    existed: false,
    path: "/home/wack/notes.txt",
    sha256: hash("new"),
  });
  const update = {
    tool: "write_file" as const,
    input: { filePath: path, content: "new", expectedSha256: hash("seed") },
  };
  const fresh = await pin();
  for (const _attempt of [1, 2]) {
    const result = checked(
      await runOperation(store, fresh, update, tool("update", "write_file"), "run"),
    );
    expect(result).toEqual({ existed: true, path, sha256: hash("new") });
  }
  expect(await connection.readFile({ path })).toEqual(new TextEncoder().encode("new"));
});

test("unauthorized, steered, cancelled, or mismatched calls fail before execution", async () => {
  const { store, pin } = await fixture();
  const reference = await pin();
  const owner = tool("delete");
  const { session: current } = owner;
  const member = discordAuth({ ...pilot, organizer: false });
  const outsider = { ...organizer, attributes: { ...organizer.attributes, guildId: "other" } };
  for (const caller of [
    { ...owner, session: { ...current, auth: { ...current.auth, current: member } } },
    { ...owner, session: { ...current, auth: { ...current.auth, current: outsider } } },
    { ...owner, session: { ...current, auth: { ...current.auth, steeredBy: [member] } } },
    { ...owner, abortSignal: AbortSignal.abort() },
    { ...owner, toolName: "write_file" },
  ]) {
    const result = await runOperation(
      store,
      reference,
      { tool: "bash", input: { command: "rm seed.txt" } },
      caller,
      "run",
    );
    expect(Result.isError(result)).toBe(true);
  }
  expect(await pin()).toEqual(reference);
});

test("an idle connection can resume without losing edits", async () => {
  const { provider, store, pin, state, artifact, connection } = await fixture();
  const action = { tool: "bash" as const, input: { command: "printf X >> seed.txt" } };
  const ref = await pin();
  checked(await runOperation(store, ref, action, tool("idle"), "run"));
  await connection.close?.();
  await provider.onSessionIdle?.(session(), state, {});
  const resumed = await provider.resume(session(), artifact, state);
  checked(await runOperation(store, ref, action, tool("idle"), "run"));
  expect(await resumed.readFile({ path })).toEqual(new TextEncoder().encode("seedX"));
  await provider.onSessionEnd(session(), state, { reason: "completed" });
  const next = session("other");
  const moved = discordAuth({
    ...pilot,
    parent: "100000000000000099",
    thread: "100000000000000099",
  });
  const reopened = await provider.start(
    { ...next, session: { ...next.session, auth: { current: moved, initiator: moved } } },
    undefined,
    artifact,
  );
  expect(await reopened.connection.readFile({ path })).toEqual(new TextEncoder().encode("seedX"));
});

test("an unconfigured text session never needs a database connection", async () => {
  const provider = durableBashImplementation(
    () => panic("Unexpected storage access"),
    () => false,
  );
  await provider.onSessionIdle?.(session(), wireNull, {});
  await provider.onSessionEnd(session(), wireNull, { reason: "completed" });
});
