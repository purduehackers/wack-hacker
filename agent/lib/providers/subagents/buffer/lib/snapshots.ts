import { Result } from "better-result";
import { and, eq, gte, lte } from "drizzle-orm";
import { json, z } from "zod";

import {
  InvalidInput,
  InvariantViolated,
  type KnownError,
  messageOf,
  Transient,
  UpstreamError,
} from "../../../../../../shared/core/errors.ts";
import { stored } from "../../../../../../shared/core/json.ts";
import { tursoConfig } from "../../../env.ts";
import { bufferSnapshots, getDb, type Db } from "../../../shared/db/index.ts";
import { allowedOrganizations, executeBuffer } from "./client.ts";

const postSchema = z.record(z.string(), json());
const storedPosts = stored(z.array(postSchema));
const pageSchema = z.object({
  edges: z.array(z.object({ node: postSchema })).nullish(),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
});

function snapshotQuery<T>(operation: string, run: (db: Db) => Promise<T>) {
  return Result.tryPromise({
    try: () => run(getDb(tursoConfig())),
    catch: (cause) => new Transient({ operation, detail: messageOf(cause) }),
  });
}

async function collectPosts(organizationId: string, signal: AbortSignal) {
  const posts: Array<z.output<typeof postSchema>> = [];
  const variables = {
    input: {
      organizationId,
      filter: { status: ["sent"] },
      sort: [{ field: "dueAt", direction: "desc" }],
    },
    first: 100,
  };
  let after: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await executeBuffer(
      "posts",
      after === undefined ? variables : { ...variables, after },
      "edges { node { id channelId channelService dueAt metricsUpdatedAt metrics { type unit value } } }",
      "snapshot-read",
      signal,
    );
    if (Result.isError(result)) return Result.err(result.error);
    const parsed = pageSchema.safeParse(result.value.data);
    if (!result.value.ok || !parsed.success) {
      return Result.err(
        new UpstreamError({
          service: "Buffer",
          status: 502,
          detail: "Buffer snapshot query failed",
        }),
      );
    }
    const { edges, pageInfo } = parsed.data;
    for (const edge of edges ?? []) posts.push(edge.node);
    if (!pageInfo.hasNextPage) return Result.ok({ posts, complete: true });
    if (!pageInfo.endCursor || pageInfo.endCursor === after) {
      return Result.err(
        new UpstreamError({
          service: "Buffer",
          status: 502,
          detail: "Snapshot pagination did not advance",
        }),
      );
    }
    after = pageInfo.endCursor;
  }
  return Result.ok({ posts, complete: false });
}

/** Keep one observation per UTC day. Label collections that exceed 2,000 posts as partial. */
export async function collectBufferSnapshots(
  signal: AbortSignal,
): Promise<Result<void, KnownError>> {
  return Result.gen(async function* () {
    const organizations = yield* allowedOrganizations();
    for (const organizationId of organizations) {
      const observedAt = new Date().toISOString();
      const id = `${organizationId}:${observedAt.slice(0, 10)}`;
      const observation = { id, organizationId, observedAt };
      const [previous] = yield* Result.await(
        snapshotQuery("check Buffer snapshot", (db) =>
          db
            .select({ status: bufferSnapshots.status })
            .from(bufferSnapshots)
            .where(eq(bufferSnapshots.id, id)),
        ),
      );
      if (previous?.status === "complete") continue;
      const collection = await collectPosts(organizationId, signal);
      const saved = await collection.andThenAsync(({ posts, complete }) =>
        snapshotQuery("save Buffer snapshot", (db) => {
          const values = {
            ...observation,
            status: complete ? "complete" : "partial",
            data: JSON.stringify(posts),
          };
          return db
            .insert(bufferSnapshots)
            .values(values)
            .onConflictDoUpdate({ target: bufferSnapshots.id, set: values });
        }),
      );
      if (Result.isError(saved)) {
        yield* Result.await(
          snapshotQuery("record failed Buffer snapshot", (db) =>
            db
              .insert(bufferSnapshots)
              .values({ ...observation, status: "failed", data: "[]" })
              .onConflictDoNothing(),
          ),
        );
        return Result.err(saved.error);
      }
    }
    return Result.ok();
  });
}

/** Restrict history to configured organizations and report incomplete or truncated observations. */
export async function readBufferSnapshots(
  organizationId: string,
  from: string,
  to: string,
  limit: number,
) {
  return Result.gen(async function* () {
    const organizations = yield* allowedOrganizations();
    if (!organizations.includes(organizationId)) {
      return Result.err(
        new InvalidInput({
          subject: "Buffer organization",
          issues: ["Organization is outside the configured Buffer scope"],
        }),
      );
    }
    const results = yield* Result.await(
      snapshotQuery("read Buffer snapshots", (db) =>
        db
          .select()
          .from(bufferSnapshots)
          .where(
            and(
              eq(bufferSnapshots.organizationId, organizationId),
              gte(bufferSnapshots.observedAt, from),
              lte(bufferSnapshots.observedAt, to),
            ),
          )
          .orderBy(bufferSnapshots.observedAt)
          .limit(limit + 1),
      ),
    );
    const snapshots = [];
    for (const row of results.slice(0, limit)) {
      const decoded = storedPosts.safeParse(row.data);
      if (!decoded.success) {
        return Result.err(
          new InvariantViolated({
            invariant: "Buffer snapshots contain a list of posts",
            detail: `Invalid snapshot ${row.id}`,
          }),
        );
      }
      snapshots.push({
        id: row.id,
        observedAt: row.observedAt,
        status: row.status,
        posts: decoded.data.map((post) => ({ ...post, observedAt: row.observedAt })),
      });
    }
    return Result.ok({
      snapshots,
      complete: results.length <= limit && snapshots.every((row) => row.status === "complete"),
    });
  });
}
