/** @fileoverview The gateway reads immutable attachments for one authenticated answer. */

import { createHash } from "node:crypto";

import type { Client } from "@libsql/client";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

import { discordAuth, recheckCapability } from "./access.ts";
import { database } from "./database.ts";
import { discordId } from "./policy.ts";
import type { Subject } from "./wire.ts";

export const maxBytes = 8_000_000;
const inlineLimit = 1_048_576;
const file = z.strictObject({
  name: z
    .string()
    .max(96)
    .regex(/^[\w-]+\.(?:txt|md|csv|json|png|svg|jpg|jpeg|webp|gif|pdf|mp4|webm)$/iu),
  description: z.string().max(500),
  size: z.int().min(1).max(maxBytes),
});
export const fileSummary = file.pick({ name: true, size: true });
const storedFile = file.extend({ id: z.hash("sha256"), fingerprint: z.hash("sha256") });
const workspace = z.union([z.boolean(), z.literal("native")]);
const receipt = storedFile.extend({ group: z.hash("sha256"), workspace });
const batch = z
  .array(receipt)
  .min(1)
  .max(9)
  .refine(
    (items) =>
      new Set(items.map((item) => item.name)).size === items.length &&
      new Set(items.map((item) => item.id)).size === items.length &&
      items.reduce((sum, item) => sum + item.size, 0) <= maxBytes,
  );
export const staged = z.strictObject({ status: z.literal("staged"), files: batch });
const coordinate = z.string().min(1).max(256);
export const artifacts = z.strictObject({ session: coordinate, turn: coordinate, files: batch });
export type Artifacts = z.output<typeof artifacts>;
type Scope = Subject &
  Pick<Artifacts, "session" | "turn"> & { workspace: z.output<typeof workspace> };
export interface OutputFile {
  name: string;
  description: string;
  bytes: Buffer;
}

class ArtifactUnavailable extends TaggedError("ArtifactUnavailable")<{ message: string }> {}
function unavailable() {
  return Result.err(
    new ArtifactUnavailable({ message: "Unavailable artifact or missing authorization." }),
  );
}
interface PrivateStore {
  upload(path: string, bytes: Buffer): Promise<boolean>;
  download(path: string, size: number): Promise<Result<Buffer, ArtifactUnavailable>>;
}

const privateStore: PrivateStore = {
  async upload(path, bytes) {
    const token = (
      process.env.BLOB_READ_WRITE_TOKEN ?? process.env.ARTIFACT_READ_WRITE_TOKEN
    )?.trim();
    if (!token) return false;
    const sdk = await Result.tryPromise(() => import("@vercel/blob"));
    if (Result.isError(sdk)) return false;
    const { put } = sdk.value;
    const result = await put(path, bytes, {
      token,
      access: "private",
      allowOverwrite: false,
      addRandomSuffix: false,
      ttlDays: 1,
      cacheControlMaxAge: 60,
      contentType: "application/octet-stream",
      abortSignal: AbortSignal.timeout(10_000),
    });
    return result.pathname === path;
  },
  async download(path, size) {
    const token = (
      process.env.BLOB_READ_WRITE_TOKEN ?? process.env.ARTIFACT_READ_WRITE_TOKEN
    )?.trim();
    if (!token) return unavailable();
    const sdk = await Result.tryPromise(() => import("@vercel/blob"));
    if (Result.isError(sdk)) return unavailable();
    const { get } = sdk.value;
    const response = await get(path, {
      token,
      access: "private",
      useCache: false,
      abortSignal: AbortSignal.timeout(8000),
    });
    if (response?.statusCode !== 200 || response.blob.pathname !== path) return unavailable();
    return readPrivateStream(response.stream, size);
  },
};

/** A compressed private GET can report zero for size. Count actual bytes against the SQL receipt. */
export async function readPrivateStream(stream: ReadableStream<Uint8Array>, size: number) {
  if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) return unavailable();
  const blocks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > size) return unavailable();
    blocks.push(chunk);
  }
  return total === size ? Result.ok(Buffer.concat(blocks)) : unavailable();
}

function hash(text: string | Buffer) {
  return createHash("sha256").update(text).digest("hex");
}

function binding(subject: Subject, ids: Pick<Artifacts, "session" | "turn">) {
  const bot = discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID).data;
  return (
    bot &&
    hash(
      JSON.stringify([
        bot,
        subject.parent,
        subject.thread,
        subject.owner,
        subject.organizer,
        subject.source,
        ids.session,
        ids.turn,
      ]),
    )
  );
}

function fingerprint(item: Omit<z.output<typeof receipt>, "fingerprint">, bytes: Buffer) {
  return hash(
    JSON.stringify([
      item.id,
      item.workspace,
      item.group,
      item.name,
      item.description,
      item.size,
      hash(bytes),
    ]),
  );
}
function blobPath(id: string) {
  return "wack/discord/" + id;
}

const row = storedFile.extend({ content: z.string().max(1_400_000), expires_at: z.int() });

/** Read the exact reserved bytes. A worker can reconcile a lost Blob acknowledgement by digest. */
async function read(
  db: Client,
  scope: string,
  item: z.output<typeof receipt>,
  storage: PrivateStore,
) {
  const found = await db.execute({
    sql: "SELECT id,name,description,size,fingerprint,content,expires_at FROM discord_artifacts WHERE id=? AND scope=? AND expires_at>?",
    args: [item.id, scope, Date.now()],
  });
  const saved = row.safeParse(found.rows[0]).data;
  if (
    !saved ||
    saved.fingerprint !== item.fingerprint ||
    saved.size !== item.size ||
    saved.name !== item.name ||
    saved.description !== item.description
  )
    return unavailable();
  const raw =
    saved.content === ""
      ? await storage.download(blobPath(item.id), item.size)
      : Result.ok(Buffer.from(saved.content, "base64"));
  if (Result.isError(raw)) return raw;
  const body = raw.value;
  if (
    !body ||
    body.length !== item.size ||
    fingerprint(item, body) !== item.fingerprint ||
    saved.expires_at <= Date.now()
  )
    return unavailable();
  return Result.ok({ name: item.name, description: item.description, attachment: body });
}

/** Reserve the ID before uploading. A duplicate worker may only read the first writer's result. */
export async function stageFiles(
  db: Client,
  op: Scope,
  call: string,
  files: OutputFile[],
  storage = privateStore,
) {
  const scope = binding(op, op);
  if (!scope || !call || !op.session || !op.turn) return unavailable();
  const group = hash(
    JSON.stringify(files.map(({ name, description, bytes }) => [name, description, hash(bytes)])),
  );
  const entries = files.map(({ bytes, name, description }, index) => {
    const metadata = {
      name,
      description,
      size: bytes.length,
      workspace: op.workspace,
      group,
      id: hash(JSON.stringify([scope, call, index])),
    };
    return {
      ...metadata,
      fingerprint: fingerprint(metadata, bytes),
    };
  });
  const result = staged.safeParse({ status: "staged", files: entries }).data;
  if (!result) return unavailable();
  const expiry = Date.now() + 3_600_000;
  for (const [i, item] of entries.entries()) {
    const bytes = files[i]?.bytes;
    if (!bytes) return unavailable();
    const written = await db.execute({
      sql: `INSERT INTO discord_artifacts(id,scope,fingerprint,name,description,size,content,expires_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      args: [
        item.id,
        scope,
        item.fingerprint,
        item.name,
        item.description,
        item.size,
        bytes.length > inlineLimit ? "" : bytes.toString("base64"),
        expiry,
      ],
    });
    if (!written.rowsAffected) {
      if (Result.isError(await read(db, scope, item, storage))) return unavailable();
    } else if (item.size > inlineLimit && !(await storage.upload(blobPath(item.id), bytes)))
      return unavailable();
  }
  return Result.ok(result);
}

/** Only committed tool receipts from the same source, requester, turn and destination can paint. */
export async function deliveryFiles(
  job: Subject,
  manifest: Artifacts,
  db = database(),
  recheck = recheckCapability,
  storage = privateStore,
) {
  const scope = binding(job, manifest);
  if (!scope || !db || !artifacts.safeParse(manifest).success) return unavailable();
  const auth = discordAuth(job);
  const origins = manifest.files.map((entry) => entry.workspace);
  const virtual = origins.includes(true);
  const native = origins.includes("native");
  const current = async () =>
    (await recheck(auth, "public.create")) &&
    (!virtual || (await recheck(auth, "workspace.virtual"))) &&
    (!native ||
      (job.organizer &&
        job.parent === process.env.WACK_ORGANIZER_SANDBOX_CHANNEL_ID &&
        (await recheck(auth, "workspace.native")) &&
        (await recheck(auth, "organization.read"))));
  const result = await Result.tryPromise(async () => {
    if (!(await current())) return unavailable();
    const uploads = [];
    for (const item of manifest.files) {
      const entry = await read(db, scope, item, storage);
      if (Result.isError(entry)) return unavailable();
      uploads.push(entry.value);
    }
    return (await current()) ? Result.ok(uploads) : unavailable();
  });
  return Result.isOk(result) ? result.value : unavailable();
}

/** Blob has its own private-store expiry, while Discord receipts expire after one hour. */
export async function expireArtifacts(db = database()) {
  if (db)
    await Result.tryPromise(() =>
      db.execute({ sql: "DELETE FROM discord_artifacts WHERE expires_at<=?", args: [Date.now()] }),
    );
}
