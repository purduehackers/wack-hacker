/**
 * @fileoverview Keep generated files private to the requester and channel.
 * A reply can expose a complete set of files from one dispatch.
 * Public sharing requires a separate upload.
 */
import { createHash } from "node:crypto";

import { put, get } from "@vercel/blob";
import {
  InvalidInput,
  InvariantViolated,
  NotFound,
  Transient,
  Unauthenticated,
  UpstreamError,
} from "@wack/io/errors.ts";
import { jsonCodec, wireNull } from "@wack/io/json.ts";
import { Result } from "better-result";
import { and, eq, gt, inArray } from "drizzle-orm";
import type { ToolContext } from "eve/tools";
import { json as jsonSchema, z } from "zod";

import { tursoConfig } from "../../../../../lib/db/index.ts";
import { agentArtifacts, getDb } from "../../../../../lib/db/index.ts";
import { env } from "../../env.ts";
import { artifactIdSchema } from "./schema.ts";
export { artifactIdSchema } from "./schema.ts";

export const MAX_ARTIFACT_BYTES = 8_000_000;
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAX_ATTACHMENTS = 10;
const MAX_REPLY_BYTES = 24_000_000;
export type ArtifactRow = typeof agentArtifacts.$inferSelect;

const scopeSchema = z.object({
  ownerId: z.string().min(1),
  scopeId: z.string().min(1),
  dispatchId: z.string().min(1),
});

export type ArtifactScope = Readonly<z.output<typeof scopeSchema>>;

/** Use the render destination when the agent works outside the original channel. */
export function artifactScope(ctx: ToolContext): Result<ArtifactScope, Unauthenticated> {
  const auth = ctx.session.auth.current;
  const parsed = scopeSchema.safeParse({
    ownerId: auth?.principalId,
    scopeId:
      auth?.attributes.renderChannelId ??
      auth?.attributes.threadId ??
      auth?.attributes.channelId ??
      ctx.session.id,
    dispatchId: auth?.attributes.discordDispatchId ?? ctx.session.id,
  });
  if (!parsed.success)
    return Result.err(new Unauthenticated({ reason: "Missing artifact owner or destination" }));
  return Result.ok(parsed.data);
}

function storageToken(access: "private" | "public") {
  const token =
    access === "private" ? env.ARTIFACT_READ_WRITE_TOKEN : env.ARTIFACT_PUBLIC_READ_WRITE_TOKEN;
  if (!token)
    return Result.err(
      new UpstreamError({
        service: "Vercel Blob",
        status: 503,
        detail:
          access === "private"
            ? "Private artifact storage is not configured"
            : "Public media storage is not configured",
      }),
    );
  return Result.ok(token);
}

/** Keep signed URLs and database credentials out of tool errors. */
function storageOperation<T>(operation: string, run: () => Promise<T>) {
  return Result.tryPromise({
    try: run,
    catch: () => new Transient({ operation, detail: "Artifact storage unavailable" }),
  });
}

export interface ArtifactInput {
  readonly key: string;
  readonly kind: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly body: Buffer;
  readonly metadata: z.JSONType;
  readonly visible?: boolean;
  readonly retained?: boolean;
}

function findArtifact(id: string) {
  return getDb(tursoConfig()).select().from(agentArtifacts).where(eq(agentArtifacts.id, id)).get();
}

/** Reuse a previous upload only for the same requester, dispatch, file and content. */
export function saveArtifact(scope: ArtifactScope, input: ArtifactInput) {
  return Result.gen(async function* () {
    if (input.body.length > MAX_ARTIFACT_BYTES)
      return Result.err(
        new InvalidInput({
          subject: "artifact",
          issues: ["Artifact exceeds the 8 MB delivery limit"],
        }),
      );
    const sha256 = createHash("sha256").update(input.body).digest("hex");
    const id = createHash("sha256")
      .update(
        `${scope.ownerId}:${scope.scopeId}:${scope.dispatchId}:${input.key}:${input.filename}:${sha256}`,
      )
      .digest("hex")
      .slice(0, 32);
    const previous = yield* Result.await(storageOperation("Find artifact", () => findArtifact(id)));
    if (previous !== undefined) return Result.ok(previous);

    const token = yield* storageToken("private");
    const pathname = `artifacts/${id}/${input.filename}`;
    const saved = yield* Result.await(
      storageOperation("Save artifact", async () => {
        await put(pathname, input.body, {
          access: "private",
          token,
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: input.mediaType,
        });
        await getDb(tursoConfig())
          .insert(agentArtifacts)
          .values({
            id,
            ...scope,
            kind: input.kind,
            filename: input.filename,
            mediaType: input.mediaType,
            bytes: input.body.length,
            sha256,
            pathname,
            metadata: JSON.stringify(input.metadata),
            visible: input.visible ?? false,
            retained: input.retained ?? false,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + RETENTION_MS).toISOString(),
          })
          .onConflictDoNothing();
        return findArtifact(id);
      }),
    );
    if (saved === undefined)
      return Result.err(
        new InvariantViolated({
          invariant: "Saved artifacts have metadata",
          detail: "Artifact metadata was not persisted",
        }),
      );
    return Result.ok(saved);
  });
}

/** Hide expired files and files from other requesters or channels behind the same error. */
export function artifactForScope(id: string, scope: Pick<ArtifactScope, "ownerId" | "scopeId">) {
  return Result.gen(async function* () {
    if (!artifactIdSchema.safeParse(id).success)
      return Result.err(
        new InvalidInput({ subject: "artifact ID", issues: ["Expected 32 hex digits"] }),
      );
    const row = yield* Result.await(
      storageOperation("Read artifact metadata", () =>
        getDb(tursoConfig())
          .select()
          .from(agentArtifacts)
          .where(
            and(
              eq(agentArtifacts.id, id),
              eq(agentArtifacts.ownerId, scope.ownerId),
              eq(agentArtifacts.scopeId, scope.scopeId),
            ),
          )
          .get(),
      ),
    );
    if (
      row === undefined ||
      (!row.retained && row.publicUrl === wireNull && row.expiresAt < new Date().toISOString())
    )
      return Result.err(new NotFound({ kind: "Artifact", id }));
    return Result.ok(row);
  });
}

/** Check both length and digest before any file leaves private storage. */
export function artifactBytes(row: ArtifactRow) {
  return Result.gen(async function* () {
    const token = yield* storageToken("private");
    const response = yield* Result.await(
      storageOperation("Get artifact", () => get(row.pathname, { access: "private", token })),
    );
    if (response?.statusCode !== 200 || response.stream === undefined)
      return Result.err(new NotFound({ kind: "Artifact body", id: row.id }));
    const bytes = yield* Result.await(
      storageOperation("Read artifact body", () => new Response(response.stream).arrayBuffer()),
    );
    const body = Buffer.from(bytes);
    if (body.length !== row.bytes || createHash("sha256").update(body).digest("hex") !== row.sha256)
      return Result.err(
        new InvariantViolated({
          invariant: "Artifact bytes match the stored digest",
          detail: "Artifact integrity check failed",
        }),
      );
    return Result.ok(body);
  });
}

const metadataSchema = jsonCodec(jsonSchema());
const altSchema = z.object({ alt: z.string().max(1000) });

/** Include only files attached to this reply, in creation order. */
export function deliveryArtifacts(dispatchId: string) {
  return Result.gen(async function* () {
    const records = yield* Result.await(
      storageOperation("List reply attachments", () =>
        getDb(tursoConfig())
          .select()
          .from(agentArtifacts)
          .where(
            and(
              eq(agentArtifacts.dispatchId, dispatchId),
              eq(agentArtifacts.visible, true),
              gt(agentArtifacts.expiresAt, new Date().toISOString()),
            ),
          )
          .orderBy(agentArtifacts.createdAt),
      ),
    );
    if (records.length > MAX_ATTACHMENTS)
      return Result.err(
        new InvalidInput({
          subject: "reply",
          issues: [
            "This reply has more than 10 attachments. Split the report into multiple replies.",
          ],
        }),
      );
    const attachments = [];
    for (const row of records) {
      const metadata = metadataSchema.safeParse(row.metadata);
      if (!metadata.success)
        return Result.err(
          new InvariantViolated({
            invariant: "Artifact metadata contains valid JSON",
            detail: row.id,
          }),
        );
      const alt = altSchema.safeParse(metadata.data).data?.alt;
      const file = {
        id: row.id,
        filename: row.filename,
        mediaType: row.mediaType,
        bytes: row.bytes,
        sha256: row.sha256,
      };
      attachments.push(alt === undefined ? file : { ...file, description: alt });
    }
    return Result.ok(attachments);
  });
}

/** Attach a complete set of files together, within the Discord reply budget. */
export async function attachArtifacts(ids: readonly string[], scope: ArtifactScope) {
  const result = await storageOperation("Attach files", () =>
    getDb(tursoConfig()).transaction(async (tx) => {
      const records = await tx
        .select()
        .from(agentArtifacts)
        .where(eq(agentArtifacts.dispatchId, scope.dispatchId));
      const requested = records.filter(
        (row) =>
          ids.includes(row.id) && row.ownerId === scope.ownerId && row.scopeId === scope.scopeId,
      );
      if (requested.length !== ids.length)
        return Result.err(
          new InvalidInput({ subject: "reply", issues: ["Reply attachments are not complete"] }),
        );
      const visible = records.filter((row) => row.visible || ids.includes(row.id));
      if (
        visible.length > MAX_ATTACHMENTS ||
        visible.reduce((sum, row) => sum + row.bytes, 0) > MAX_REPLY_BYTES
      )
        return Result.err(
          new InvalidInput({
            subject: "reply",
            issues: ["Reply exceeds 10 attachments or 24 MB. Request fewer files."],
          }),
        );
      await tx
        .update(agentArtifacts)
        .set({ visible: true })
        .where(inArray(agentArtifacts.id, [...ids]));
      return Result.ok();
    }),
  );
  return Result.flatten(result);
}

/** Publish only on request. Keep the public file pinned. */
export function publishArtifact(id: string, scope: ArtifactScope) {
  return Result.gen(async function* () {
    const row = yield* Result.await(artifactForScope(id, scope));
    if (row.publicUrl !== wireNull) return Result.ok({ id, url: row.publicUrl });
    const token = yield* storageToken("public");
    const body = yield* Result.await(artifactBytes(row));
    const url = yield* Result.await(
      storageOperation("Publish artifact", async () => {
        const publicBlob = await put(`media/${row.id}/${row.filename}`, body, {
          access: "public",
          token,
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: row.mediaType,
        });
        await getDb(tursoConfig())
          .update(agentArtifacts)
          .set({ publicUrl: publicBlob.url, retained: true })
          .where(eq(agentArtifacts.id, id));
        return publicBlob.url;
      }),
    );
    return Result.ok({ id, url });
  });
}
