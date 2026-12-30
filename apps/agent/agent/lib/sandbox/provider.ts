/** @fileoverview A Discord requester owns one workspace across sessions. Prepared artifacts contain seed bytes only. */

import { Result } from "better-result";
import { SandboxSessionGoneError, type SandboxProviderImplementation } from "eve/sandbox/provider";
import { z } from "zod";

import { toSandbox } from "./boundary.ts";
import { InvalidInput } from "./failure.ts";
import { workspaceScope, workspaceOwner } from "./operation.ts";
import { createConnection } from "./session.ts";
import { capture, restore, snapshotSchema } from "./snapshot.ts";
import type { WorkspaceStore } from "./store.ts";

const artifactSchema = z.strictObject({
  version: z.literal(2),
  snapshot: snapshotSchema,
});
const stateSchema = z.strictObject({
  version: z.literal(2),
  scope: z.string().regex(/^[a-f0-9]{64}$/u),
  generation: z.uuid(),
});
type Artifact = z.output<typeof artifactSchema>;
type State = z.output<typeof stateSchema>;

function invalid() {
  return new InvalidInput({
    subject: "sandbox checkpoint",
    issues: ["Invalid version, state or session owner."],
  });
}

function validateState(sessionId: string, state: Readonly<State>) {
  const parsed = stateSchema.safeParse(state);
  if (!parsed.success || parsed.data.scope !== workspaceScope(sessionId))
    return Result.err(invalid());
  return Result.ok(parsed.data);
}

/** The build step never opens a database connection or looks up host paths. */
export function durableBashImplementation(
  store: () => WorkspaceStore,
  configured: () => boolean = () => true,
): SandboxProviderImplementation<undefined, Artifact, State, Record<never, never>> {
  return {
    async prepare(ctx) {
      const fs = await toSandbox(await restore({ version: 1, entries: [] }));
      await fs.mkdir("/home/wack", { recursive: true });
      const seed = createConnection(await toSandbox(await capture(fs)));
      await ctx.populate(seed.connection);
      await seed.connection.stop();
      return { version: 2, snapshot: seed.snapshot() };
    },
    async start(ctx, _options, input) {
      const artifact = artifactSchema.safeParse(input);
      if (!artifact.success) return toSandbox(Result.err(invalid()));
      const database = store();
      const record = await toSandbox(
        await database.open(workspaceScope(workspaceOwner(ctx.session)), artifact.data.snapshot),
      );
      const state: State = { version: 2, scope: record.scope, generation: record.generation };
      const { connection } = createConnection(record.snapshot, {
        store: database,
        reference: state,
      });
      return { connection, state };
    },
    async resume(ctx, _artifact, input) {
      const owner = workspaceOwner(ctx.session);
      const legacy = input.scope === workspaceScope(ctx.session.id);
      const state = await toSandbox(validateState(legacy ? ctx.session.id : owner, input));
      const database = store();
      const read = await database.read(state.scope, state.generation);
      if (Result.isError(read) && read.error.reason === "stale")
        return toSandbox(Result.err(new SandboxSessionGoneError("Workspace generation ended.")));
      const record = await toSandbox(read);
      const personal = legacy
        ? await toSandbox(await database.open(workspaceScope(owner), record.snapshot))
        : record;
      return createConnection(personal.snapshot, { store: database, reference: personal })
        .connection;
    },
    /** Eve skips prewarming with zero idle delay. Virtual commands own no idle processes. */
    async onSessionIdle() {},
    async onSessionEnd(ctx, input, { reason }) {
      if (!input || !configured() || reason !== "deleted") return;
      // Deleting one session must leave its owner's cross-session workspace intact.
      if (input.scope !== workspaceScope(ctx.session.id)) return;
      const state = await toSandbox(validateState(ctx.session.id, input));
      await toSandbox(await store().delete(state.scope, state.generation, false));
    },
  };
}
