/** @fileoverview Reject unsafe VM settings and exercise restart behavior against real libSQL. */

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { join } from "node:path";

import { type Client, createClient } from "@libsql/client";
import { panic, Result } from "better-result";
import { emptySessionView } from "eve/events";
import { z } from "zod";

import { dynamicEvaluate } from "../../../../node_modules/eve/dist/src/dynamic/definition.js";
import { publishArtifact, publication } from "../../agent/lib/artifacts.ts";
import { nativeRequest, organizerRequest } from "../../agent/lib/sandbox/native-program.ts";
import { type openNative } from "../../agent/lib/sandbox/native-provider.ts";
import { reconcileNative, retireComputer } from "../../agent/lib/sandbox/native-store.ts";
import { runNative } from "../../agent/lib/sandbox/native.ts";
import { hash, workspaceOwner, workspaceScope } from "../../agent/lib/sandbox/operation.ts";
import { WorkspaceStore } from "../../agent/lib/sandbox/store.ts";
import native from "../../agent/tools/native.ts";
import { discordAuth } from "../../lib/access.ts";
import { deliveryFiles } from "../../lib/artifacts.ts";
import { wireNull } from "../../lib/wire.ts";
import { organizer, pilot, usePolicyFixture } from "../policy-fixture.ts";

type Provider = NonNullable<Parameters<typeof openNative>[2]>;
type Box = Awaited<ReturnType<Provider["get"]>>;
type Session = ReturnType<Box["currentSession"]>;
type Command = Parameters<Session["runCommand"]>[0];

const name = "wack-shared";
const settings = {
  WACK_ORGANIZER_SANDBOX_NAME: name,
  WACK_ORGANIZER_SANDBOX_CHANNEL_ID: pilot.parent,
  TURSO_DATABASE_URL: "libsql://native.invalid",
  TURSO_AUTH_TOKEN: "fixture",
};
const previous = Object.keys(settings).map((key) => [key, process.env[key]] as const);
const policy = {
  environment: "organizer",
  initiative: "off",
  memory: "ephemeral",
  cooldownSeconds: 0,
  dailyBudget: 0,
  capabilities: [
    "workspace.native",
    "organization.read",
    "organization.draft",
    "public.create",
    "workspace.virtual",
  ],
};
const scratch = { task: { kind: "run", command: "printf scratch" } } as const;
const list = { task: { kind: "list", project: "hack-night" } } as const;
const actor = discordAuth({ ...pilot, organizer: false });
const clients: Client[] = [];

usePolicyFixture();
beforeEach(() => {
  Object.assign(process.env, settings);
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({ [pilot.parent]: policy });
});
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function caller(callId = "invoke", current = organizer) {
  return {
    callId,
    toolName: "native",
    abortSignal: new AbortController().signal,
    session: {
      id: "workspace",
      turn: { id: "turn", sequence: 1 },
      auth: { current, initiator: current },
    },
  };
}

async function fixture() {
  const db = createClient({ url: "file::memory:" });
  clients.push(db);
  for (const migration of [
    "0002_workspace_receipts",
    "0006_native",
    "0007_native_lifecycle",
    "0012_artifacts",
  ]) {
    const url = join(import.meta.dir, "../../../../migrations/", migration + ".sql");
    await db.executeMultiple(await Bun.file(url).text());
  }
  const calls: Command[] = [];
  const stops: AbortSignal[] = [];
  const creates: Parameters<Provider["create"]>[0][] = [];
  const gets: Parameters<Provider["get"]>[0][] = [];
  const session: Session = {
    routes: [],
    timeout: 300_000,
    async readFileToBuffer() {
      return Buffer.from("image");
    },
    async writeFiles() {},
    async runCommand(spec) {
      calls.push(spec);
      return { exitCode: 0, stdout: async () => "success", stderr: async () => "" };
    },
    async stop({ signal }) {
      stops.push(signal);
      return { session: { status: "stopped" }, snapshot: { status: "created" } };
    },
  };
  const box: Box = {
    name,
    persistent: true,
    tags: { audience: pilot.parent },
    currentSnapshotId: "snapshot",
    sourceSnapshotId: "snapshot",
    timeout: 300_000,
    credentials: undefined,
    mounts: undefined,
    networkId: undefined,
    networkPolicy: "allow-all",
    currentSession: () => session,
    async update(options) {
      if (options.ports) session.routes = [];
      Object.assign(box, options);
    },
  };
  const sdk: Provider = {
    async create(options) {
      creates.push(options);
      if (options?.persistent) Object.assign(box, { tags: options.tags, timeout: options.timeout });
      return options?.persistent ? box : { ...box, persistent: false };
    },
    async get(options) {
      gets.push(options);
      return box;
    },
  };
  return { db, sdk, calls, gets, creates, stops, session, box, recheck: async () => true };
}

test("discovery requires storage with an allowed, unsteered principal", async () => {
  const discover = dynamicEvaluate(native);
  const state = {
    session: caller().session,
    view: emptySessionView(),
    model: { id: "test" },
    channel: { kind: "channel:discord" as const, metadata: {} },
    turn: wireNull,
    now: new Date(0),
    messages: async () => [],
    memo: async () => panic("No memo"),
    getSandbox: async () => panic("No sandbox"),
  };
  expect(await discover(state)).not.toBe(wireNull);
  const auth = { ...state.session.auth, steeredBy: [actor] };
  expect(await discover({ ...state, session: { ...state.session, auth } })).toBe(wireNull);
  delete process.env.TURSO_AUTH_TOKEN;
  expect(await discover(state)).toBe(wireNull);
});

test("a native file reaches only its authorized Discord answer with the same hash", async () => {
  const services = await fixture();
  const source = "100000000000000009";
  const ctx = caller("publish");
  const publish = {
    ...ctx,
    toolName: "publish_artifact",
    session: { ...ctx.session, turn: { ...ctx.session.turn, metadata: { source } } },
  };
  const input = {
    filePath: "/wack/projects/demo/output/thumbnail.png",
    sha256: hash(Buffer.from("image")),
    description: "Poster",
  };
  expect(
    publication.safeParse({ ...input, filePath: "/wack/projects/demo/../private.png" }).success,
  ).toBe(false);
  const saved = await publishArtifact(input, publish, services);
  if (saved.status !== "staged") return panic("File not staged");
  expect(JSON.stringify(saved)).not.toContain("image");
  const manifest = { files: saved.files, session: ctx.session.id, turn: ctx.session.turn.id };
  const origin = { ...pilot, source };
  const sent = await deliveryFiles(origin, manifest, services.db, services.recheck);
  expect(sent.isOk() && sent.value[0]?.attachment.toString()).toBe("image");
  expect(
    (
      await deliveryFiles(origin, manifest, services.db, async (_, c) => c !== "workspace.native")
    ).isErr(),
  ).toBe(true);
  expect(
    (
      await publishArtifact(
        { ...input, sha256: "a".repeat(64) },
        { ...publish, callId: "different" },
        services,
      )
    ).status,
  ).toBe("unavailable");
});

test("disposable commands get internet access without credentials or repeated execution", async () => {
  const services = await fixture();
  const ctx = caller("call", actor);
  expect(await runNative(scratch, ctx, services)).toEqual({
    status: "completed",
    exitCode: 0,
    stdout: "success",
    stderr: "",
  });
  expect(await runNative(scratch, ctx, services)).toEqual({ status: "recorded", exitCode: 0 });
  expect(await runNative({ task: { kind: "run", command: "changed" } }, ctx, services)).toEqual({
    status: "denied",
  });
  await runNative(scratch, caller("second"), services);
  expect(services.gets).toBeEmpty();
  expect(services.creates).toHaveLength(2);
  for (const options of services.creates) {
    expect(options).toMatchObject({
      persistent: false,
      networkPolicy: "allow-all",
      timeout: 300_000,
      ports: [],
      resources: { vcpus: 1 },
    });
    for (const key of ["env", "credentials", "mounts", "source", "name"])
      expect(options).not.toHaveProperty(key);
  }
  expect(services.calls[0]).not.toHaveProperty("cwd");
  expect(services.calls[0]).toMatchObject({
    sudo: false,
    timeoutMs: 240_000,
  });
  expect(services.stops).toHaveLength(2);
  const rows = await services.db.execute("SELECT * FROM native_operations");
  expect(JSON.stringify(rows.rows)).not.toContain("printf scratch");
});

test("the computer follows the organizer, public and steered callers stay isolated", async () => {
  const services = await fixture();
  const ctx = caller();
  const steered = {
    ...ctx,
    session: { ...ctx.session, auth: { ...ctx.session.auth, steeredBy: [actor] } },
  };
  for (const denied of [
    caller("member", actor),
    steered,
    { ...ctx, abortSignal: AbortSignal.abort() },
    { ...ctx, toolName: "bash" },
  ]) {
    expect(await runNative(list, denied, services)).toEqual({ status: "denied" });
  }
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({
    [pilot.parent]: { ...policy, environment: "project" },
  });
  expect(services.gets).toBeEmpty();
  expect(services.creates).toBeEmpty();
  expect((await runNative(list, ctx, services)).status).toBe("completed");
});

test("a named machine boots once with internet access and resumes its own snapshot", async () => {
  const services = await fixture();
  const first = mock(services.sdk.get.bind(services.sdk));
  services.sdk.get = first;
  expect((await runNative(list, caller(), services)).status).toBe("completed");
  expect(services.creates[0]).toMatchObject({
    name,
    persistent: true,
    tags: { audience: pilot.parent },
    networkPolicy: "allow-all",
    keepLastSnapshots: { count: 1 },
  });
  expect((await runNative(list, caller("second"), services)).status).toBe("completed");
  expect(services.gets.map((get) => get.resume)).toEqual([false, true]);
  expect(services.calls.map((call) => call.sudo)).toEqual([true, false, true, false]);
  expect(services.calls[1]?.cwd).toBe("/wack/projects/hack-night");
  first.mockRejectedValueOnce({ response: { status: 410 } });
  expect((await runNative(list, caller("lost"), services)).status).toBe("unavailable");
  first.mockRejectedValueOnce({ response: { status: 404 } });
  expect((await runNative(list, caller("missing"), services)).status).toBe("unavailable");
  services.sdk.get = async () => ({ ...services.box, networkId: "other" });
  expect((await runNative(list, caller("drift"), services)).status).toBe("unavailable");
  expect(services.creates).toHaveLength(1);
  expect(services.stops).toHaveLength(2);
});

test("an existing organizer computer drops the old outbound rules before resume", async () => {
  const services = await fixture();
  expect((await runNative(list, caller(), services)).status).toBe("completed");
  const update = mock(services.box.update.bind(services.box));
  services.box.update = update;
  const get = services.sdk.get.bind(services.sdk);
  services.sdk.get = async (options) => {
    if (options.resume) expect(services.box.networkPolicy).toBe("allow-all");
    return get(options);
  };
  for (const networkPolicy of ["deny-all", { allow: ["pypi.org"] }]) {
    Object.assign(services.box, { networkPolicy });
    expect((await runNative(list, caller(crypto.randomUUID()), services)).status).toBe("completed");
  }
  expect((await runNative(list, caller("unchanged"), services)).status).toBe("completed");
  expect(update).toHaveBeenCalledTimes(2);
  expect(services.creates).toHaveLength(1);
});

test("resuming a named machine closes provider-added ports before running any commands", async () => {
  const services = await fixture();
  expect((await runNative(list, caller(), services)).status).toBe("completed");
  const port = { port: 30_000, subdomain: "test", url: "https://test.invalid" };
  services.session.routes = [port];
  const update = mock(services.box.update.bind(services.box));
  services.box.update = update;
  expect((await runNative(list, caller("fresh"), services)).status).toBe("completed");
  expect(update.mock.calls[0]?.[0]).toEqual({ ports: [] });
  services.session.routes = [port];
  services.box.update = async () => false;
  expect((await runNative(list, caller("unsafe"), services)).status).toBe("unavailable");
  expect(services.calls).toHaveLength(4);
});

test("an identity change or lost snapshot cannot attach another filesystem", async () => {
  const services = await fixture();
  expect((await runNative(list, caller(), services)).status).toBe("completed");
  for (const replacement of [
    { tags: { ...services.box.tags, audience: actor.principalId } },
    { tags: { ...services.box.tags, generation: crypto.randomUUID() } },
    { currentSnapshotId: undefined },
    { sourceSnapshotId: "other" },
  ]) {
    services.sdk.get = async () => ({ ...services.box, ...replacement });
    expect((await runNative(list, caller(crypto.randomUUID()), services)).status).toBe(
      "unavailable",
    );
  }
  expect(services.creates).toHaveLength(1);
  expect(services.calls).toHaveLength(2);
  expect(services.stops).toHaveLength(1);
});

test("a lost create acknowledgement pins the same generation for recovery", async () => {
  const services = await fixture();
  const original = services.sdk.create.bind(services.sdk);
  services.sdk.create = async (options) => {
    await original(options);
    return panic("lost response");
  };
  expect((await runNative(list, caller(), services)).status).toBe("unavailable");
  expect((await runNative(list, caller("recovery"), services)).status).toBe("completed");
  expect(services.creates).toHaveLength(1);
  expect(services.gets.map((get) => get.resume)).toEqual([false, true]);
});

test("the database rejects a new audience or a previous unbound computer before provider access", async () => {
  const services = await fixture();
  expect((await runNative(list, caller(), services)).status).toBe("completed");
  await services.db.execute("UPDATE native_computers SET audience = '100000000000000009'");
  expect((await runNative(list, caller("other-room"), services)).status).toBe("unavailable");
  await services.db.execute("DELETE FROM native_computers");
  expect((await runNative(list, caller("legacy"), services)).status).toBe("unavailable");
  expect(services.gets).toBeEmpty();
  expect(services.creates).toHaveLength(1);
});

test("retirement is generation-bound and cannot interrupt an active command", async () => {
  const services = await fixture();
  const original = services.session.stop.bind(services.session);
  const target = () => ({
    name,
    audience: pilot.parent,
    generation: services.box.tags?.generation ?? "",
  });
  services.session.stop = async (options) => {
    expect(await retireComputer(services.db, target())).toBe(false);
    return original(options);
  };
  expect((await runNative(list, caller(), services)).status).toBe("completed");
  expect(await retireComputer(services.db, { ...target(), generation: crypto.randomUUID() })).toBe(
    false,
  );
  expect(await retireComputer(services.db, target())).toBe(true);
  expect((await runNative(list, caller("retired"), services)).status).toBe("unavailable");
  expect(services.gets).toBeEmpty();
  expect(services.creates).toHaveLength(1);
});

test("access changes at startup or before output block the command or its result", async () => {
  const services = await fixture();
  for (const limit of [0, 1, 2, 3]) {
    let remaining = limit;
    const recheck = async () => remaining-- > 0;
    expect(await runNative(list, caller(String(limit)), { ...services, recheck })).toEqual({
      status: "denied",
    });
  }
  expect(services.stops).toHaveLength(3);
  expect(services.calls).toHaveLength(3);
});

test("an interrupted writer keeps the lease until recovery without replaying the old call", async () => {
  const services = await fixture();
  const original = services.session.stop.bind(services.session);
  services.session.stop = async () => panic("lost response");
  expect(await runNative(list, caller(), services)).toEqual({ status: "unknown" });
  expect(await runNative(list, caller("race"), services)).toEqual({ status: "busy" });
  await services.db.execute("UPDATE native_operations SET expires_at = 0");
  services.session.stop = original;
  expect((await runNative(list, caller("later"), services)).status).toBe("completed");
  expect(await runNative(list, caller(), services)).toEqual({ status: "unknown" });
  expect(services.calls).toHaveLength(4);
});

test("provider failure and cancellation close the VM while verbose commands keep their outcome", async () => {
  const services = await fixture();
  services.session.runCommand = async () => panic("private detail");
  expect(await runNative(scratch, caller(), services)).toEqual({ status: "unknown" });
  const cancel = new AbortController();
  services.session.runCommand = async () => {
    cancel.abort();
    return panic("cancelled");
  };
  expect(
    await runNative(scratch, { ...caller("abort"), abortSignal: cancel.signal }, services),
  ).toEqual({ status: "unknown" });
  services.session.runCommand = async ({ stdout }) => {
    stdout.write(Buffer.alloc(32_769));
    return { exitCode: 0, stdout: async () => panic("oversized"), stderr: async () => "" };
  };
  expect(await runNative(scratch, caller("logs"), services)).toMatchObject({
    status: "completed",
    exitCode: 0,
    stdout: "\0".repeat(16_384),
  });
  expect(services.stops.map((signal) => signal.aborted)).toEqual([false, false, false]);
});

test("organizers can create a project and run new programs without deployment settings", async () => {
  const services = await fixture();
  const task = {
    kind: "work",
    project: "hack-night.web",
    command: "bun install && bun run build",
  } as const;
  expect(organizerRequest(false, false).safeParse({ task }).success).toBe(false);
  expect(organizerRequest(true, false).safeParse({ task }).success).toBe(true);
  expect(nativeRequest.safeParse({ task: { ...task, project: "../other" } }).success).toBe(false);
  expect((await runNative({ task }, caller("public", actor), services)).status).toBe("denied");
  expect((await runNative({ task }, caller(), services)).status).toBe("completed");
  expect(services.calls[1]).toMatchObject({ cwd: "/wack/projects/hack-night.web", sudo: false });
  expect(services.calls[1]?.args).toEqual(["--noprofile", "--norc", "-c", task.command, "wack"]);
});

async function storedOperation(db: Client) {
  const query = await db.execute(
    "SELECT operation_key AS key, fingerprint, effect_key AS effect, workspace FROM native_operations",
  );
  return (
    z
      .object({
        key: z.string(),
        fingerprint: z.string(),
        effect: z.string(),
        workspace: z.string(),
      })
      .safeParse(query.rows[0]).data ?? panic("missing operation")
  );
}

test("a fresh call ID cannot repeat an uncertain shared mutation", async () => {
  const services = await fixture();
  const task = { kind: "work", project: "hack-night", command: "./update.sh" } as const;
  services.session.stop = async () => panic("lost acknowledgement");
  expect(await runNative({ task }, caller(), services)).toEqual({ status: "unknown" });
  await services.db.execute("UPDATE native_operations SET expires_at = 0");
  expect(await runNative({ task }, caller("new"), services)).toEqual({ status: "unknown" });
  const operation = await storedOperation(services.db);
  const confirmed = { status: "completed", exitCode: 0 } as const;
  const witness = hash("inspected provider record");
  expect(await reconcileNative(services.db, operation, confirmed, "")).toBe(false);
  expect(
    await reconcileNative(
      services.db,
      { ...operation, fingerprint: hash("changed") },
      confirmed,
      witness,
    ),
  ).toBe(false);
  expect(await reconcileNative(services.db, operation, confirmed, witness)).toBe(true);
  expect(await reconcileNative(services.db, operation, { status: "absent" }, witness)).toBe(false);
  expect(await runNative({ task }, caller(), services)).toEqual({
    status: "recorded",
    exitCode: 0,
  });
  expect(services.calls).toHaveLength(2);
});

test("proof of an absent write can only release the effect after its lease expires", async () => {
  const services = await fixture();
  const task = { kind: "work", project: "hack-night", command: "./update.sh" } as const;
  const stop = services.session.stop.bind(services.session);
  services.session.stop = async () => panic("lost acknowledgement");
  expect(await runNative({ task }, caller(), services)).toEqual({ status: "unknown" });
  const operation = await storedOperation(services.db);
  const absent = { status: "absent" } as const;
  const evidence = hash("provider confirmed no effect");
  expect(await reconcileNative(services.db, operation, absent, evidence)).toBe(false);
  await services.db.execute("UPDATE native_operations SET expires_at = 0");
  expect(await reconcileNative(services.db, operation, absent, evidence)).toBe(true);
  expect(await runNative({ task }, caller(), services)).toEqual({ status: "unavailable" });
  expect(services.calls).toHaveLength(2);
  services.session.stop = stop;
  expect((await runNative({ task }, caller("fresh"), services)).status).toBe("completed");
  expect(services.calls).toHaveLength(4);
});

test("imports pin binary and text data in the same session and cannot overwrite", async () => {
  const services = await fixture();
  const text = "Report $(example) with $HOME as ordinary data.";
  const task = {
    kind: "import",
    project: "community",
    source: "/workspace/notes.md",
    filename: "notes.txt",
    sha256: hash(text),
  } as const;
  for (const filename of ["../bad.txt", ".env", "bad$.txt", "/wack/notes.txt"]) {
    expect(nativeRequest.safeParse({ task: { ...task, filename } }).success).toBe(false);
  }
  const store = new WorkspaceStore(services.db);
  const entries = [
    { name: "notes", content: text, mode: 0o644 },
    { name: "script", content: text, mode: 0o755 },
    { name: "binary", content: "\0", mode: 0o644 },
    { name: "large", content: "x".repeat(16_385), mode: 0o644 },
  ];
  const created = await store.open(workspaceScope(workspaceOwner(caller().session)), {
    version: 1,
    entries: entries.map(({ name, content, mode }) => ({
      kind: "file",
      path: "/workspace/" + name + ".md",
      data: Buffer.from(content).toString("base64"),
      mode,
      mtime: 1,
    })),
  });
  expect(Result.isOk(created)).toBe(true);
  const ctx = caller("foreign", discordAuth({ ...pilot, owner: "100000000000000099" }));
  expect(
    (await runNative({ task }, { ...ctx, session: { ...ctx.session, id: "foreign" } }, services))
      .status,
  ).toBe("denied");
  expect(
    (await runNative({ task: { ...task, sha256: hash("changed") } }, caller("changed"), services))
      .status,
  ).toBe("denied");
  expect(services.gets).toBeEmpty();
  const stage = mock(services.session.writeFiles);
  services.session.writeFiles = stage;
  for (const { name, content } of entries.slice(1)) {
    const input = { ...task, source: "/workspace/" + name + ".md", sha256: hash(content) };
    expect((await runNative({ task: input }, caller(name), services)).status).toBe("completed");
  }
  expect((await runNative({ task }, caller(), services)).status).toBe("completed");
  const args = services.calls.at(-1)?.args;
  expect(args?.slice(-3)).toEqual([
    "notes.txt",
    stage.mock.calls.at(-1)?.[0][0]?.path ?? panic("missing staged file"),
    task.sha256,
  ]);
  expect(args?.[3]).toContain("ln -T");
  expect(args?.[3]).not.toContain(text);
});

test("a scratch command can read its requester's staged audio", async () => {
  const services = await fixture();
  const ctx = caller();
  const bytes = Buffer.from("OggS\0clip");
  const attachment = "/workspace/.eve/attachments/" + hash(bytes).slice(0, 16) + "/upload-1.ogg";
  const store = new WorkspaceStore(services.db);
  const created = await store.open(workspaceScope(workspaceOwner(ctx.session)), {
    version: 1,
    entries: [
      { kind: "file", path: attachment, mode: 0o644, mtime: 1, data: bytes.toString("base64") },
    ],
  });
  expect(created.isOk()).toBe(true);
  const stage = mock(services.session.writeFiles);
  services.session.writeFiles = stage;
  const input = { task: { kind: "run", command: "wc -c /tmp/attachment", attachment } } as const;
  expect((await runNative(input, ctx, services)).status).toBe("completed");
  expect(stage.mock.calls[0]?.[0]).toEqual([{ path: "/tmp/attachment", content: bytes }]);
  const other = caller("another", discordAuth({ ...pilot, owner: "100000000000000099" }));
  expect((await runNative(input, other, services)).status).toBe("denied");
  expect(stage).toHaveBeenCalledTimes(1);
});
