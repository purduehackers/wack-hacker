/**
 * @fileoverview A workspace contains only virtual files under three durable roots.
 * Validate the whole tree before restoring bytes. A command cannot mount host files.
 */
import { posix } from "node:path";

import { InvalidInput, messageOf } from "@repo/shared/errors";
import { Result } from "better-result";
import { InMemoryFs, type IFileSystem } from "just-bash";
import { z } from "zod";

import { toSandbox } from "./boundary.ts";

export const limits = {
  bytes: 4 * 1024 * 1024,
  fileBytes: 3 * 1024 * 1024,
  entries: 1024,
  pathBytes: 1024,
  sourceBytes: 64 * 1024,
  outputBytes: 256 * 1024,
  commandMs: 10_000,
  snapshotBytes: 6 * 1024 * 1024,
};

const roots = ["/workspace", "/home", "/tmp"];

function invalid(issue: string) {
  return new InvalidInput({ subject: "workspace", issues: [issue] });
}

/** Require canonical absolute paths to avoid aliases in snapshots and quota checks. */
export function isPersistentPath(path: string): boolean {
  return (
    path.length <= limits.pathBytes &&
    Buffer.byteLength(path) <= limits.pathBytes &&
    !path.includes("\0") &&
    posix.resolve("/", path) === path &&
    roots.some((root) => path === root || path.startsWith(`${root}/`))
  );
}

function validTarget(path: string, target: string): boolean {
  return (
    target.length > 0 &&
    Buffer.byteLength(target) <= limits.pathBytes &&
    isPersistentPath(posix.resolve(posix.dirname(path), target))
  );
}

const pathSchema = z.string().refine(isPersistentPath, "Invalid workspace path");
const modeSchema = z.int().min(0).max(0o7777);
// CPython passes the file type alongside permissions. The snapshot already stores the entry kind.
const unixMode = z
  .int()
  .min(0)
  .max(0o177777)
  .transform((mode) => mode & 0o7777);
const mtimeSchema = z.int().min(0).max(8_640_000_000_000_000);
const metadata = { path: pathSchema, mode: modeSchema, mtime: mtimeSchema };
const entrySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...metadata,
    kind: z.literal("file"),
    data: z.base64().max((limits.fileBytes * 4) / 3),
  }),
  z.strictObject({ ...metadata, kind: z.literal("directory") }),
  z.strictObject({
    path: pathSchema,
    kind: z.literal("symlink"),
    target: z.string().min(1).max(limits.pathBytes),
  }),
]);

export const snapshotSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(entrySchema).max(limits.entries),
});
export type Snapshot = z.output<typeof snapshotSchema>;

/** Count implicit parents too. A link or file cannot own child entries. */
function validate(value: Snapshot): Result<Snapshot, InvalidInput> {
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success) return Result.err(invalid("Invalid workspace snapshot"));
  const { entries } = parsed.data;
  const explicit = new Set<string>();
  const paths = new Set(roots);
  const directories = new Set(roots);
  let bytes = 0;
  for (const entry of entries) {
    if (explicit.has(entry.path)) return Result.err(invalid("Duplicate workspace path"));
    explicit.add(entry.path);
    paths.add(entry.path);
    for (let parent = posix.dirname(entry.path); parent !== "/"; parent = posix.dirname(parent)) {
      paths.add(parent);
      directories.add(parent);
    }
    if (paths.size > limits.entries) return Result.err(invalid("Workspace entry limit exceeded"));
    if (entry.kind === "file") bytes += Buffer.byteLength(entry.data, "base64");
    if (bytes > limits.bytes) return Result.err(invalid("Workspace byte limit exceeded"));
    if (entry.kind === "symlink" && !validTarget(entry.path, entry.target))
      return Result.err(invalid("Symlink leaves workspace"));
  }
  if (entries.some((entry) => entry.kind !== "directory" && directories.has(entry.path)))
    return Result.err(invalid("Workspace parent must be a directory"));
  if (Buffer.byteLength(JSON.stringify(parsed.data)) > limits.snapshotBytes)
    return Result.err(invalid("Encoded workspace snapshot limit exceeded"));
  return Result.ok(parsed.data);
}

function emptyVolume() {
  const volume = new InMemoryFs({}, { maxTotalBytes: limits.bytes });
  for (const root of roots) volume.mkdirSync(root);
  return volume;
}

/** Create links last so restoring another entry never follows a saved link. */
async function load(volume: InMemoryFs, snapshot: Snapshot) {
  for (const entry of snapshot.entries) {
    if (entry.kind === "directory") await volume.mkdir(entry.path, { recursive: true });
    if (entry.kind === "file")
      await volume.writeFile(entry.path, Buffer.from(entry.data, "base64"));
  }
  for (const entry of snapshot.entries) {
    if (entry.kind === "symlink") await volume.symlink(entry.target, entry.path);
  }
  for (const entry of snapshot.entries) {
    if (entry.kind === "symlink") continue;
    await volume.chmod(entry.path, entry.mode);
    const time = new Date(entry.mtime);
    await volume.utimes(entry.path, time, time);
  }
}

function fileBytes(content: string | Uint8Array, options: Parameters<InMemoryFs["writeFile"]>[2]) {
  const encoding = options instanceof Object ? options.encoding : options;
  // just-bash treats strings with the ascii option as UTF-8.
  const format = encoding === "ascii" ? "utf8" : encoding;
  return content instanceof Uint8Array ? content.byteLength : Buffer.byteLength(content, format);
}

/**
 * Expose only the asynchronous filesystem API. Synchronous and lazy writes on the
 * backing volume would skip per-file limits and symbolic link checks.
 */
export class WorkspaceFs implements IFileSystem {
  #volume = emptyVolume();
  #queue = Promise.resolve();

  /** Restore a validated volume into a fresh per-operation handle. */
  static async fromSnapshot(value: Snapshot): Promise<Result<WorkspaceFs, InvalidInput>> {
    const snapshot = validate(value);
    if (Result.isError(snapshot)) return snapshot;
    return Result.tryPromise({
      try: async () => {
        const fs = new WorkspaceFs();
        await load(fs.#volume, snapshot.value);
        return fs;
      },
      catch: (cause) => invalid(messageOf(cause)),
    });
  }

  /** Serialize shell pipeline writes so two concurrent appends cannot overrun a file. */
  private mutate(path: string, action: (absolute: string) => Promise<Result<void, InvalidInput>>) {
    const absolute = posix.resolve("/workspace", path);
    const pending = this.#queue.then(() =>
      Result.tryPromise({
        try: async () => {
          if (!isPersistentPath(absolute))
            return Result.err(invalid("Only /workspace, /home and /tmp are writable"));
          const paths = new Set(this.#volume.getAllPaths());
          paths.delete("/");
          paths.add(absolute);
          let parent = posix.dirname(absolute);
          while (parent !== "/" && !paths.has(parent)) {
            paths.add(parent);
            parent = posix.dirname(parent);
          }
          if (paths.size > limits.entries)
            return Result.err(invalid("Workspace entry limit exceeded"));
          if (parent !== "/" && !(await this.#volume.lstat(parent)).isDirectory)
            return Result.err(invalid("Workspace parent must be a directory"));
          return action(absolute);
        },
        catch: (cause) => invalid(messageOf(cause)),
      }),
    );
    this.#queue = pending.then(() => {});
    return pending.then((result) => toSandbox(Result.flatten(result)));
  }

  /** A recursive copy may fail after creating some of its destination tree. */
  private async transfer(
    source: string,
    dest: string,
    apply: (draft: InMemoryFs, src: string) => Promise<void>,
  ) {
    const src = posix.resolve("/workspace", source);
    if (!isPersistentPath(src) || roots.includes(src) || roots.includes(dest))
      return Result.err(invalid("Cannot transfer workspace roots or external files"));
    const before = await capture(this);
    if (Result.isError(before)) return Result.err(before.error);
    const draft = emptyVolume();
    await load(draft, before.value);
    await apply(draft, src);
    // Moving a relative link may change whether it still points inside a durable root.
    const after = await capture(draft);
    if (Result.isError(after)) return Result.err(after.error);
    this.#volume = draft;
    return Result.ok(undefined);
  }

  writeFile(
    path: string,
    content: string | Uint8Array,
    options?: Parameters<InMemoryFs["writeFile"]>[2],
  ) {
    return this.mutate(path, async (absolute) => {
      if (fileBytes(content, options) > limits.fileBytes)
        return Result.err(invalid("Workspace file limit exceeded"));
      const own = content instanceof Uint8Array ? Uint8Array.from(content) : content;
      await this.#volume.writeFile(absolute, own, options);
      return Result.ok(undefined);
    });
  }

  appendFile(
    path: string,
    content: string | Uint8Array,
    options?: Parameters<InMemoryFs["appendFile"]>[2],
  ) {
    return this.mutate(path, async (absolute) => {
      const size = (await this.#volume.exists(absolute))
        ? (await this.#volume.stat(absolute)).size
        : 0;
      if (size + fileBytes(content, options) > limits.fileBytes)
        return Result.err(invalid("Workspace file limit exceeded"));
      const own = content instanceof Uint8Array ? Uint8Array.from(content) : content;
      await this.#volume.appendFile(absolute, own, options);
      return Result.ok(undefined);
    });
  }

  mkdir(path: string, options?: Parameters<InMemoryFs["mkdir"]>[1]) {
    return this.mutate(path, async (absolute) => {
      await this.#volume.mkdir(absolute, options);
      return Result.ok(undefined);
    });
  }

  createExclusive(path: string, options: Parameters<InMemoryFs["createExclusive"]>[1]) {
    return this.mutate(path, async (absolute) => {
      const permissions = unixMode.safeParse(options.mode);
      if (!permissions.success) return Result.err(invalid("Invalid workspace mode"));
      await this.#volume.createExclusive(absolute, { ...options, mode: permissions.data });
      return Result.ok(undefined);
    });
  }

  rm(path: string, options?: Parameters<InMemoryFs["rm"]>[1]) {
    return this.mutate(path, async (absolute) => {
      if (roots.includes(absolute)) return Result.err(invalid("Cannot remove workspace roots"));
      await this.#volume.rm(absolute, options);
      return Result.ok(undefined);
    });
  }

  cp(src: string, dest: string, options?: Parameters<InMemoryFs["cp"]>[2]) {
    return this.mutate(dest, (absolute) =>
      this.transfer(src, absolute, (volume, from) => volume.cp(from, absolute, options)),
    );
  }

  mv(src: string, dest: string) {
    return this.mutate(dest, (absolute) =>
      this.transfer(src, absolute, (volume, from) => volume.mv(from, absolute)),
    );
  }

  chmod(path: string, mode: number) {
    return this.mutate(path, async (absolute) => {
      const permissions = unixMode.safeParse(mode);
      if (!permissions.success) return Result.err(invalid("Invalid workspace mode"));
      await this.#volume.chmod(absolute, permissions.data);
      return Result.ok(undefined);
    });
  }

  utimes(path: string, accessed: Date, modified: Date) {
    return this.mutate(path, async (absolute) => {
      if (!mtimeSchema.safeParse(modified.getTime()).success)
        return Result.err(invalid("Invalid workspace mtime"));
      await this.#volume.utimes(absolute, new Date(accessed), new Date(modified));
      return Result.ok(undefined);
    });
  }

  symlink(target: string, path: string) {
    return this.mutate(path, async (absolute) => {
      if (!validTarget(absolute, target)) return Result.err(invalid("Symlink leaves workspace"));
      await this.#volume.symlink(target, absolute);
      return Result.ok(undefined);
    });
  }

  link(_existingPath: string, _newPath: string) {
    return toSandbox(Result.err<void, InvalidInput>(invalid("Hard links are not supported")));
  }

  readFile(...args: Parameters<InMemoryFs["readFile"]>) {
    return this.#volume.readFile(...args);
  }
  readFileBytes(path: string) {
    return this.#volume.readFileBytes(path);
  }
  async readFileBuffer(path: string) {
    return Uint8Array.from(await this.#volume.readFileBuffer(path));
  }
  exists(path: string) {
    return this.#volume.exists(path);
  }
  async stat(path: string) {
    const info = await this.#volume.stat(path);
    return { ...info, mtime: new Date(info.mtime) };
  }
  async lstat(path: string) {
    const info = await this.#volume.lstat(path);
    return { ...info, mtime: new Date(info.mtime) };
  }
  readdir(path: string) {
    return this.#volume.readdir(path);
  }
  readdirWithFileTypes(path: string) {
    return this.#volume.readdirWithFileTypes(path);
  }
  resolvePath(base: string, path: string) {
    return this.#volume.resolvePath(base, path);
  }
  getAllPaths() {
    return this.#volume.getAllPaths();
  }
  readlink(path: string) {
    return this.#volume.readlink(path);
  }
  realpath(path: string) {
    return this.#volume.realpath(path);
  }
}

/** Stable ordering lets the session detect unscoped changes by comparing snapshots. */
export async function capture(fs: IFileSystem): Promise<Result<Snapshot, InvalidInput>> {
  const read = await Result.tryPromise({
    try: async () => {
      const entries: Snapshot["entries"] = [];
      for (const path of fs.getAllPaths().sort()) {
        if (path === "/") continue;
        const stat = await fs.lstat(path);
        const meta = { path, mode: stat.mode, mtime: stat.mtime.getTime() };
        if (stat.isSymbolicLink)
          entries.push({ path, kind: "symlink", target: await fs.readlink(path) });
        else if (stat.isDirectory) entries.push({ ...meta, kind: "directory" });
        else
          entries.push({
            ...meta,
            kind: "file",
            data: Buffer.from(await fs.readFileBuffer(path)).toString("base64"),
          });
      }
      return entries;
    },
    catch: (cause) => invalid(messageOf(cause)),
  });
  if (Result.isError(read)) return read;
  return validate({ version: 1, entries: read.value });
}

/** Refuse malformed input before allocating any virtual files. */
export function restore(value: Snapshot) {
  return WorkspaceFs.fromSnapshot(value);
}
