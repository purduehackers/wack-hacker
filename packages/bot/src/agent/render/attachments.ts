/**
 * @fileoverview Discord replaces all attachments on each file edit.
 * Reconcile a single list of charts and answer files against the remote message.
 */
import { createHash } from "node:crypto";

import { DISCORD_WRITE_TIMEOUT_MS } from "@repo/shared/conversations";
import { Transient } from "@repo/shared/errors";
import { MAX_ATTACHMENTS, type RenderArtifact } from "@repo/shared/wire";
import { Result } from "better-result";
import type { Client, RESTPatchAPIChannelMessageJSONBody } from "discord.js";
import { z } from "zod";

import type { AgentError } from "../client.ts";
import { type DiscordError, toDiscordError } from "./discord-error.ts";

const MAX_UPLOAD_BYTES = 24_000_000;
const messageSchema = z.object({
  attachments: z.array(z.object({ id: z.string().min(1), filename: z.string().min(1) })),
});
export type ArtifactLoader = (artifact: RenderArtifact) => Promise<Result<Buffer, AgentError>>;

/** Reserve file slots and the upload budget for charts before adding a copy of the answer. */
export function fitsReply(artifacts: readonly RenderArtifact[]): boolean {
  return (
    artifacts.length <= MAX_ATTACHMENTS &&
    artifacts.reduce((total, file) => total + file.bytes, 0) <= MAX_UPLOAD_BYTES
  );
}

/** Use a content identifier so a changed answer cannot reuse a stale Markdown file. */
export function markdownReply(body: string) {
  const data = Buffer.from(body, "utf8");
  const sha256 = createHash("sha256").update(data).digest("hex");
  const descriptor: RenderArtifact = {
    id: sha256.slice(0, 32),
    filename: "response.md",
    mediaType: "text/markdown",
    bytes: data.length,
    sha256,
  };
  return { descriptor, data };
}

/** A stable filename lets a replay recover each upload after a lost response. */
export interface AttachmentSync {
  readonly rest: Pick<Client["rest"], "get" | "patch">;
  readonly channelId: string;
  readonly messageId: string;
  readonly artifacts: readonly RenderArtifact[];
  readonly load: ArtifactLoader;
  readonly beforeWrite: () => Promise<boolean>;
}

function failure(detail: string) {
  return new Transient({ operation: "synchronize reply attachments", detail });
}

async function remoteFiles(request: () => Promise<unknown>) {
  const response = await Result.tryPromise({
    try: request,
    catch: toDiscordError("synchronize reply attachments"),
  });
  if (Result.isError(response)) return response;
  const message = messageSchema.safeParse(response.value);
  if (!message.success) return Result.err(failure("Malformed attachment response"));
  const uploads = new Map(message.data.attachments.map(({ filename, id }) => [filename, id]));
  return Result.ok(uploads);
}

/** File components must use the same attachment URL as the upload. */
export function remoteName(artifact: RenderArtifact) {
  return `wack-${artifact.id}-${artifact.filename}`;
}

function matchesReply(uploads: ReadonlyMap<string, string>, artifacts: readonly RenderArtifact[]) {
  return (
    uploads.size === artifacts.length && artifacts.every((item) => uploads.has(remoteName(item)))
  );
}

/** Reuse existing files by name, validate new bytes and verify the render lease before upload. */
export async function synchronizeAttachments({
  rest,
  channelId,
  messageId,
  artifacts,
  load,
  beforeWrite,
}: AttachmentSync): Promise<Result<string[], DiscordError>> {
  if (!fitsReply(artifacts)) return Result.err(failure("Reply exceeds the attachment budget"));
  const route = `/channels/${channelId}/messages/${messageId}` as const;
  const current = await remoteFiles(() => rest.get(route, { signal: AbortSignal.timeout(20_000) }));
  if (Result.isError(current)) return current;
  if (matchesReply(current.value, artifacts)) return Result.ok([...current.value.values()]);
  const desired: NonNullable<RESTPatchAPIChannelMessageJSONBody["attachments"]> = [];
  const files: Array<{ name: string; data: Buffer; contentType: string }> = [];
  for (const descriptor of artifacts) {
    const filename = remoteName(descriptor);
    const id = current.value.get(filename);
    if (id !== undefined) {
      desired.push({ id, filename });
      continue;
    }
    const loaded = await load(descriptor);
    if (Result.isError(loaded)) return loaded;
    const body = loaded.value;
    if (
      body.length !== descriptor.bytes ||
      createHash("sha256").update(body).digest("hex") !== descriptor.sha256
    )
      return Result.err(failure("Downloaded artifact failed integrity verification"));
    const upload = { id: String(files.length), filename };
    desired.push(
      descriptor.description === undefined
        ? upload
        : { ...upload, description: descriptor.description },
    );
    files.push({ name: filename, data: body, contentType: descriptor.mediaType });
  }
  if (!(await beforeWrite()))
    return Result.err(failure("Render lease lost before attachment upload"));
  const updated = await remoteFiles(() =>
    rest.patch(route, {
      body: { attachments: desired },
      files,
      signal: AbortSignal.timeout(DISCORD_WRITE_TIMEOUT_MS),
    }),
  );
  if (Result.isError(updated)) return updated;
  if (!matchesReply(updated.value, artifacts))
    return Result.err(failure("Discord did not confirm the full attachment list"));
  return Result.ok([...updated.value.values()]);
}
