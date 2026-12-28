import { agentArtifacts, getDb } from "@repo/shared/db";
import { Transient } from "@repo/shared/errors";
import { del } from "@vercel/blob";
import { Result } from "better-result";
import { and, eq, isNull, lt } from "drizzle-orm";

import { env, tursoConfig } from "../../env.ts";

/** Public media and explicitly retained reports remain pinned. */
export async function cleanupArtifacts(): Promise<Result<void, Transient>> {
  const token = env.ARTIFACT_READ_WRITE_TOKEN;
  if (!token) return Result.ok();
  return Result.tryPromise({
    try: async () => {
      const db = getDb(tursoConfig());
      const expired = await db
        .select()
        .from(agentArtifacts)
        .where(
          and(
            eq(agentArtifacts.retained, false),
            isNull(agentArtifacts.publicUrl),
            lt(agentArtifacts.expiresAt, new Date().toISOString()),
          ),
        )
        .limit(500);
      for (const artifact of expired) {
        await del(artifact.pathname, { token });
        await db.delete(agentArtifacts).where(eq(agentArtifacts.id, artifact.id));
      }
    },
    catch: () =>
      new Transient({
        operation: "Clean up expired artifacts",
        detail: "Artifact storage unavailable",
      }),
  });
}
