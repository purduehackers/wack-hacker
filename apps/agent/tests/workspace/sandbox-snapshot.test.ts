/** @fileoverview These tests use the virtual filesystem without database or provider credentials. */

import { expect, test } from "bun:test";

import { Result } from "better-result";

import { toSandbox } from "../../agent/lib/sandbox/boundary.ts";
import { InvalidInput } from "../../agent/lib/sandbox/failure.ts";
import {
  capture,
  isPersistentPath,
  limits,
  restore,
  type Snapshot,
  WorkspaceFs,
} from "../../agent/lib/sandbox/snapshot.ts";

async function save(fs: WorkspaceFs) {
  return toSandbox(await capture(fs));
}

test("snapshots round-trip binary files, modes, empty directories, links and timestamps", async () => {
  const fs = new WorkspaceFs();
  const bytes = Uint8Array.of(0, 255, 128, 10);
  const path = "/workspace/dir/bytes";
  await fs.writeFile(path, bytes);
  await fs.mkdir("/home/wack/.agents/skills", { recursive: true });
  await fs.mkdir("/tmp/empty");
  await fs.symlink("bytes", "/workspace/dir/latest");
  await fs.chmod(path, 0o100600);
  await fs.utimes(path, new Date(1), new Date(42));
  const saved = await save(fs);
  const loaded = await toSandbox(await restore(saved));
  expect(await loaded.readFileBuffer("/workspace/dir/latest")).toEqual(bytes);
  expect(await loaded.readdir("/tmp/empty")).toEqual([]);
  expect((await loaded.stat(path)).mode).toBe(0o600);
  expect((await loaded.stat(path)).mtime.getTime()).toBe(42);
  expect(await save(loaded)).toEqual(saved);
  await loaded.writeFile(path, "different");
  expect(await fs.readFileBuffer(path)).toEqual(bytes);
});

test("only durable, canonical UTF-8 paths fit in a snapshot", () => {
  for (const path of ["/home", "/workspace/team", "/tmp/α"])
    expect(isPersistentPath(path)).toBe(true);
  for (const path of [
    "/",
    "/workspace2",
    "/home/../etc",
    "/tmp//path",
    "/tmp/",
    "/tmp/\0",
    "path",
    "/tmp/" + "é".repeat(510),
  ]) {
    expect(isPersistentPath(path)).toBe(false);
  }
});

test("malformed trees fail before restore including indirect parent growth", async () => {
  const file = { kind: "file", path: "/workspace/a", mode: 0o644, mtime: 0, data: "YQ==" } as const;
  const nested = { ...file, path: "/workspace/a/b" };
  const link = { kind: "symlink", path: file.path, target: "/home" } as const;
  const cases: Snapshot["entries"][] = [
    [file, file],
    [nested, file],
    [link, nested],
    [{ ...file, path: "/tmp" }],
    [{ ...file, path: "/tmp/../bad" }],
    [{ ...file, data: "broken!" }],
    [{ ...file, mtime: Number.MAX_SAFE_INTEGER }],
    [{ ...link, target: "../../etc" }],
    [{ ...link, target: "/tmp/" + "é".repeat(510) }],
    Array.from({ length: 512 }, (_, i) => ({ ...file, path: "/workspace/" + i + "/child" })),
  ];
  for (const entries of cases) {
    const result = await restore({ version: 1, entries });
    expect(Result.isError(result)).toBe(true);
  }
});

test("shell writes cannot escape virtual roots or use hard links", async () => {
  const fs = new WorkspaceFs();
  await fs.writeFile("/workspace/item", "example");
  await fs.symlink("/home", "/workspace/dir");
  const baseline = await save(fs);
  for (const attempt of [
    () => fs.writeFile("/bin/example", "no"),
    () => fs.mkdir("/etc/other"),
    () => fs.rm("/tmp", { recursive: true }),
    () => fs.link("/workspace/item", "/workspace/linked"),
    () => fs.symlink("/bin", "/workspace/escape"),
    () => fs.writeFile("/workspace/dir/child", "no"),
    () => fs.mv("/home", "/workspace/home"),
    () => fs.cp("/workspace/item", "/tmp/" + "ß".repeat(510)),
  ]) {
    await expect(attempt()).rejects.toBeInstanceOf(InvalidInput);
  }
  expect(await save(fs)).toEqual(baseline);
});

test("a relocated relative symlink cannot escape the allowed directories", async () => {
  const fs = new WorkspaceFs();
  await fs.mkdir("/workspace/group");
  await fs.symlink("../file", "/workspace/group/link");
  const before = await save(fs);
  await expect(fs.mv("/workspace/group/link", "/tmp/link")).rejects.toBeInstanceOf(InvalidInput);
  expect(await save(fs)).toEqual(before);
});

test("concurrent appends respect the per-file limit and failed copies leave no partial files", async () => {
  const fs = new WorkspaceFs();
  const path = "/workspace/items/large";
  await fs.writeFile("/workspace/items/early", "ok");
  await fs.writeFile(path, new Uint8Array(limits.fileBytes - 1));
  const writes = await Promise.allSettled([fs.appendFile(path, "a"), fs.appendFile(path, "b")]);
  expect(writes.map((item) => item.status)).toEqual(["fulfilled", "rejected"]);
  expect((await fs.stat(path)).size).toBe(limits.fileBytes);
  await expect(fs.writeFile(path, new Uint8Array(limits.fileBytes + 1))).rejects.toBeInstanceOf(
    InvalidInput,
  );
  await expect(
    fs.cp("/workspace/items", "/workspace/other", { recursive: true }),
  ).rejects.toBeInstanceOf(InvalidInput);
  expect(await fs.exists("/workspace/other")).toBe(false);
  expect((await fs.stat(path)).size).toBe(limits.fileBytes);
});

test("two exclusive creates have one winner", async () => {
  const fs = new WorkspaceFs();
  const results = await Promise.allSettled([
    fs.createExclusive("/tmp/only", { mode: 0o600 }),
    fs.createExclusive("/tmp/only", { mode: 0o644 }),
  ]);
  expect(results.map((item) => item.status)).toEqual(["fulfilled", "rejected"]);
  expect((await fs.stat("/tmp/only")).mode).toBe(0o600);
});

test("caller-owned mutable buffers and timestamps cannot change a committed file", async () => {
  const fs = new WorkspaceFs();
  const path = "/workspace/item";
  const bytes = Uint8Array.of(99, 97, 116);
  const time = new Date(123);
  await fs.writeFile(path, bytes);
  await fs.utimes(path, time, time);
  bytes.fill(0);
  time.setTime(0);
  (await fs.readFileBuffer(path)).fill(0);
  (await fs.stat(path)).mtime.setTime(0);
  (await fs.lstat(path)).mtime.setTime(0);
  expect(await fs.readFile(path)).toBe("cat");
  expect((await fs.stat(path)).mtime.getTime()).toBe(123);
});
