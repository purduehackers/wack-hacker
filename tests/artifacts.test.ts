/** @fileoverview Stage real workspace bytes and cross the same receipt boundary as Redis and Eve. */
import { afterEach, expect, mock, test } from "bun:test";
import { join } from "node:path";

import { createClient, type Client } from "@libsql/client";
import { panic, Result } from "better-result";
import type { CallObservation } from "eve/events";

import {
  prepareArtifact,
  publication,
  selectFiles,
  workspaceFiles,
} from "../agent/lib/artifacts.ts";
import { hash, workspaceScope } from "../agent/lib/sandbox/operation.ts";
import { WorkspaceStore } from "../agent/lib/sandbox/store.ts";
import { advance, decode, type Running } from "../gateway/work.ts";
import {
  deliveryFiles,
  expireArtifacts,
  readPrivateStream,
  stageFiles,
} from "../shared/artifacts.ts";
import { response } from "../shared/wire.ts";
import { organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

const op = {
  ...pilot,
  source: "100000000000000009",
  session: "session",
  turn: "turn",
  workspace: true,
};
const input = { bytes: Buffer.from("my private file"), name: "report.md", description: "Report" };
const clients: Client[] = [];
const permit = async () => true;
const ctx = {
  session: {
    auth: { initiator: organizer, current: organizer },
    turn: { id: op.turn, sequence: 1, metadata: { source: op.source } },
    id: op.session,
  },
  toolName: "publish_artifact",
  callId: "call",
  abortSignal: new AbortController().signal,
};

usePolicyFixture();
afterEach(() => {
  for (const db of clients.splice(0)) db.close();
});

async function fixture() {
  const db = createClient({ url: "file::memory:" });
  clients.push(db);
  for (const name of ["0002_workspace_receipts", "0012_artifacts"]) {
    await db.executeMultiple(
      await Bun.file(join(import.meta.dir, "../migrations", name + ".sql")).text(),
    );
  }
  return db;
}

async function staged(db: Client) {
  const receipt = await stageFiles(db, op, "call", [input]);
  if (Result.isError(receipt)) return panic("Expected a staged file.");
  return { session: op.session, turn: op.turn, files: receipt.value.files };
}

test("a pinned workspace file can reach its original reply after the gateway restarts", async () => {
  const db = await fixture();
  const store = new WorkspaceStore(db);
  const created = await store.open(workspaceScope(op.session), {
    version: 1,
    entries: [
      {
        kind: "file",
        path: "/workspace/report.md",
        data: input.bytes.toString("base64"),
        mode: 0o644,
        mtime: 1,
      },
      {
        kind: "file",
        path: "/workspace/run.md",
        data: input.bytes.toString("base64"),
        mode: 0o755,
        mtime: 1,
      },
    ],
  });
  expect(Result.isOk(created)).toBe(true);
  const args = {
    filePath: "/workspace/report.md",
    sha256: hash(input.bytes),
    description: input.description,
  };
  for (const filePath of [
    "/workspace/../report.md",
    "/tmp/report.md",
    "/workspace/.env",
    "/workspace/.private/report.md",
    "/workspace/secrets.sh",
  ]) {
    expect(publication.safeParse({ ...args, filePath }).success).toBe(false);
  }
  expect(
    await workspaceFiles({ ...args, filePath: "/workspace/run.md" }, op.session, db),
  ).toBeEmpty();
  expect(await workspaceFiles({ ...args, sha256: hash("different") }, op.session, db)).toBeEmpty();
  expect(await workspaceFiles(args, "other", db)).toBeEmpty();
  const result = await prepareArtifact(
    ctx,
    (client) => workspaceFiles(args, op.session, client),
    db,
    permit,
  );
  expect(result.status).toBe("staged");
  const call: CallObservation = {
    name: ctx.toolName,
    callId: ctx.callId,
    startedAt: "2026-12-27T18:00:00.000Z",
    label: "artifact",
    kind: "tool",
    state: "completed",
    outcome: "completed",
    output: result,
  };
  const files = selectFiles([call], op.session, op.turn);
  if (Result.isError(files) || !files.value) return panic("Expected verified files.");
  const answer = response.parse({
    kind: "answer",
    text: "Here's the report.",
    artifacts: files.value,
  });
  const job: Running = { ...op, channel: op.parent, phase: "running", at: Date.now() };
  const saved = JSON.stringify(advance(job, answer));
  expect(saved).not.toContain(input.bytes.toString("base64"));
  expect(saved).not.toContain("my private file");
  const recovered = decode(saved).data;
  if (recovered?.phase !== "paint" || !recovered.artifacts)
    return panic("Expected a paint receipt.");
  const delivered = await deliveryFiles(recovered, recovered.artifacts, db, permit);
  expect(delivered).toEqual(
    Result.ok([{ attachment: input.bytes, name: input.name, description: input.description }]),
  );
  expect(advance({ ...job, turn: "changed" }, answer).phase).toBe("running");
  expect(advance({ ...job, session: "changed" }, answer).phase).toBe("running");
  expect(
    selectFiles(
      [
        { ...call, name: "bash" },
        { ...call, hidden: true },
      ],
      op.session,
      op.turn,
    ),
  ).toEqual(Result.ok(undefined));
});

test("different speakers, audiences, bots, source messages and sessions cannot replay a receipt", async () => {
  const db = await fixture();
  const manifest = await staged(db);
  const different = "100000000000000008";
  for (const scope of [
    { parent: different },
    { thread: different },
    { owner: different },
    { source: different },
    { organizer: false },
  ]) {
    expect(Result.isError(await deliveryFiles({ ...op, ...scope }, manifest, db, permit))).toBe(
      true,
    );
  }
  for (const stale of [{ session: "other" }, { turn: "other" }]) {
    expect(Result.isError(await deliveryFiles(op, { ...manifest, ...stale }, db, permit))).toBe(
      true,
    );
  }
  process.env.DISCORD_BOT_CLIENT_ID = different;
  expect(Result.isError(await deliveryFiles(op, manifest, db, permit))).toBe(true);
});

test("permissions are checked again after staging and on the last read", async () => {
  const db = await fixture();
  const create = mock(async () => [input]);
  const steered = { ...ctx.session, auth: { ...ctx.session.auth, steeredBy: [organizer] } };
  for (const request of [
    { ...ctx, session: steered },
    { ...ctx, abortSignal: AbortSignal.abort() },
    { ...ctx, toolName: "bash" },
  ]) {
    expect(await prepareArtifact(request, create, db, permit)).toEqual({ status: "unavailable" });
  }
  expect(create).not.toHaveBeenCalled();
  let fresh = true;
  const revoke = async () => {
    fresh = false;
    return [input];
  };
  expect(await prepareArtifact(ctx, revoke, db, async () => fresh)).toEqual({
    status: "unavailable",
  });
  const manifest = await staged(db);
  expect(
    Result.isError(
      await deliveryFiles(op, manifest, db, async (_, name) => name !== "workspace.virtual"),
    ),
  ).toBe(true);
  const changed = {
    ...manifest,
    files: manifest.files.map((item) => ({ ...item, workspace: false })),
  };
  expect(Result.isError(await deliveryFiles(op, changed, db, permit))).toBe(true);
  let reads = 0;
  expect(Result.isError(await deliveryFiles(op, manifest, db, async () => ++reads <= 2))).toBe(
    true,
  );
  expect(reads).toBe(3);
});

test("missing, expired and modified content fails closed", async () => {
  const db = await fixture();
  const manifest = await staged(db);
  await db.execute("UPDATE discord_artifacts SET content='YWJj'");
  expect(Result.isError(await deliveryFiles(op, manifest, db, permit))).toBe(true);
  await db.execute({
    sql: "UPDATE discord_artifacts SET content=?, expires_at=0",
    args: [input.bytes.toString("base64")],
  });
  expect(Result.isError(await deliveryFiles(op, manifest, db, permit))).toBe(true);
  await expireArtifacts(db);
  expect((await db.execute("SELECT id FROM discord_artifacts")).rows).toBeEmpty();
  expect(Result.isError(await deliveryFiles(op, manifest, db, permit))).toBe(true);
});

test("lost private Blob acknowledgements can be reconciled but never trigger another upload", async () => {
  const db = await fixture();
  const bytes = Buffer.alloc(1_100_000, 1);
  const file = { ...input, bytes };
  const upload = mock(async (_path: string, _data: Buffer) => false);
  const download = mock(async (_path: string, _size: number) => Result.ok(bytes));
  const provider = { upload, download };
  expect(Result.isError(await stageFiles(db, op, "call", [file], provider))).toBe(true);
  const recovered = await stageFiles(db, op, "call", [file], provider);
  if (Result.isError(recovered)) return panic("Expected a verified remote receipt.");
  const manifest = { session: op.session, turn: op.turn, files: recovered.value.files };
  expect(Result.isOk(await deliveryFiles(op, manifest, db, permit, provider))).toBe(true);
  expect(
    Result.isError(
      await stageFiles(db, op, "call", [{ ...file, name: "replacement.md" }], provider),
    ),
  ).toBe(true);
  expect(
    Result.isError(
      await stageFiles(db, op, "call", [file, { ...input, name: "extra.md" }], provider),
    ),
  ).toBe(true);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(upload.mock.calls[0]?.[0]).toMatch(/^wack\/discord\/[a-f0-9]{64}$/u);
  expect(download.mock.calls[0]?.[0]).toBe(upload.mock.calls[0]?.[0]);
  const stored = await db.execute("SELECT content FROM discord_artifacts");
  expect(stored.rows.map((item) => item.content)).toEqual([""]);
  expect(JSON.stringify(manifest)).not.toContain("wack/discord");
  const damaged = { upload, download: async () => Result.ok(Buffer.alloc(bytes.length)) };
  expect(Result.isError(await deliveryFiles(op, manifest, db, permit, damaged))).toBe(true);
});

test("totals, names and duplicate files are checked before staging", async () => {
  const db = await fixture();
  const provider = { upload: mock(async () => true), download: async () => Result.ok(input.bytes) };
  for (const items of [
    [input, input],
    [{ ...input, name: "a/b.md" }],
    [{ ...input, bytes: Buffer.alloc(0) }],
    [{ ...input, bytes: Buffer.alloc(8_000_001) }],
  ]) {
    expect(Result.isError(await stageFiles(db, op, "call", items, provider))).toBe(true);
  }
  expect(provider.upload).not.toHaveBeenCalled();
  expect((await db.execute("SELECT id FROM discord_artifacts")).rows).toBeEmpty();
});

test("compressed private downloads use the exact reserved byte count, including split responses", async () => {
  const stream = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("abc"));
        controller.enqueue(Buffer.from("de"));
        controller.close();
      },
    });
  const result = await readPrivateStream(stream(), 5);
  expect(Result.isOk(result) && result.value.toString()).toBe("abcde");
  for (const size of [0, 3, 4, 6, 8_000_001])
    expect(Result.isError(await readPrivateStream(stream(), size))).toBe(true);
});
