/** @fileoverview One isolated Eve worker with the real workspace selector and workflow entries. */
import assert from "node:assert/strict";
import { join } from "node:path";

import { DISCORD_IDS } from "@repo/shared/discord";
import { wireNull } from "@repo/shared/json";
import { panic, Result } from "better-result";
import { emptySessionView } from "eve/events";
import type { RuntimeSandboxSession, SandboxEnvironment, SandboxSession } from "eve/sandbox";
import type { SandboxJson, SandboxSessionContext } from "eve/sandbox/provider";
import type { DynamicContext, WorkflowToolContext } from "eve/tools";
import { z } from "zod";

import { env } from "../../agent/env.ts";
import { authFor } from "../../agent/lib/discord/auth.ts";
import { executeBash } from "../../agent/lib/sandbox/executeBash.ts";
import { executeWriteFile } from "../../agent/lib/sandbox/executeWriteFile.ts";
import { hash } from "../../agent/lib/sandbox/operation.ts";
import select, { environment } from "../../agent/sandbox.ts";
import bash from "../../agent/tools/bash.ts";
import writeFile from "../../agent/tools/write_file.ts";
import {
  getSandboxEnvironmentRuntime,
  runWithSandboxConstructorRuntime,
} from "../../node_modules/eve/dist/src/context/sandbox-environment.js";
import { dynamicEvaluate } from "../../node_modules/eve/dist/src/dynamic/definition.js";
import { createConnectionSession } from "../../node_modules/eve/dist/src/sandbox/runtime/session.js";

assert.equal(URL.parse(env.TURSO_DATABASE_URL)?.hostname, "127.0.0.1");
const fixtureMode = process.argv[2];
assert.ok(fixtureMode === "start" || fixtureMode === "reopen");
const owner = authFor(
  {
    userId: "100000000000000001",
    username: "worker",
    nickname: "worker",
    memberRoles: [DISCORD_IDS.roles.ORGANIZER],
  },
  { channelId: "100000000000000002" },
);
const identity: SandboxSessionContext = {
  session: {
    id: "workflow-session",
    auth: { current: owner, initiator: owner },
    turn: { id: "first-turn", sequence: 0 },
  },
  kind: "session",
  storagePath: "/unused",
  resolveProjectPath: () => panic("Host paths unavailable"),
};
const { session } = identity;
const channel: DynamicContext["channel"] = { kind: "channel:discord", metadata: {} };
const provider = getSandboxEnvironmentRuntime(environment);
assert.equal(provider.providerName, "wack-durable-bash");
const artifact = await provider.implementation.prepare({
  files: { list: async () => [], read: async () => new Uint8Array(), readText: async () => "" },
  isEmpty: true,
  log: () => {},
  populate: async () => {},
  resourcesDirectory: async () => undefined,
  storagePath: identity.storagePath,
  resolveProjectPath: (path) => identity.resolveProjectPath(path),
  templateKey: () => "empty",
});

function getSandbox(): Promise<RuntimeSandboxSession>;
function getSandbox<S extends SandboxSession>(
  selected: SandboxEnvironment<undefined, S>,
): Promise<RuntimeSandboxSession<S>>;
async function getSandbox(selected?: SandboxEnvironment<undefined, SandboxSession>) {
  return selected ? selected.open() : select(identity);
}
const discovery: DynamicContext = {
  channel,
  session,
  turn: wireNull,
  view: emptySessionView(),
  now: new Date(0),
  messages: async () => [],
  model: { id: "fixture" },
  memo: async () => panic("Unexpected memo"),
  getSandbox,
};
const command = await dynamicEvaluate(bash)(discovery);
const write = await dynamicEvaluate(writeFile)(discovery);
assert(command && "execute" in command);
assert(write && "execute" in write);
assert.equal(command.execute, executeBash);
assert.equal(write.execute, executeWriteFile);
function caller(toolName: string, callId: string): WorkflowToolContext {
  return {
    session,
    channel,
    callId,
    toolName,
    abortSignal: new AbortController().signal,
    getSandbox,
    agents: {},
    agent: () => panic("No subagents"),
    ask: () => panic("No approvals"),
    getToken: () => panic("No tokens"),
    requireAuth: () => panic("No credentials"),
    to: () => panic("No cross-channel dispatch"),
  };
}

// Eve ships its local workflow host as JavaScript. Validate the exported entry before use.
const shimPath = join(
  import.meta.dir,
  "../../node_modules/eve/dist/src/hosts/local/workflow-shim.js",
);
const imported = await Result.tryPromise(() => import(shimPath));
assert(Result.isOk(imported));
const host = z.object({ runId: z.function({ input: [], output: z.string() }) });
const shim = z
  .object({
    runWithInProcessWorkflowHost: z.function({ input: [host, z.function({ input: [] })] }),
  })
  .safeParse(imported.value);
assert(shim.success);
const { runWithInProcessWorkflowHost } = shim.data;
async function workflow(runId: string, body: () => unknown) {
  return runWithInProcessWorkflowHost({ runId: () => runId }, body);
}

let state: SandboxJson | undefined;
async function start() {
  const opened = await provider.implementation.start(identity, undefined, artifact);
  state = opened.state;
  return opened.connection;
}
await runWithSandboxConstructorRuntime(
  {
    async open({ provider: runtime }) {
      assert.equal(runtime.providerName, provider.providerName);
      const connection =
        state === undefined
          ? await start()
          : await runtime.implementation.resume(identity, artifact, state);
      return {
        ...createConnectionSession(connection),
        stop: () => connection.stop(),
        delete: () => panic("Unexpected deletion"),
      };
    },
  },
  async () => {
    const filePath = "ledger.txt";
    const text = async () => {
      const sandbox = await getSandbox();
      const contents = await sandbox.readTextFile({ path: filePath });
      await sandbox.stop();
      return contents;
    };
    const unauthorized = {
      ...caller("bash", "blocked"),
      session: { ...session, auth: { ...session.auth, current: wireNull } },
    };
    await assert.rejects(
      workflow("blocked-run", () => executeBash({ command: "echo blocked" }, unauthorized)),
    );
    assert.equal(state, undefined, "Unauthorized access must never initialize a workspace");
    if (fixtureMode === "reopen") assert.equal(await text(), "AB");
    const replace = () =>
      executeWriteFile(
        { filePath, content: "A", expectedSha256: "missing" },
        caller("write_file", "create"),
      );
    const append = () =>
      executeBash(
        { command: "printf B >> ledger.txt && cat ledger.txt" },
        caller("bash", "append"),
      );
    const saved = { existed: false, path: "/workspace/ledger.txt", sha256: hash("A") };
    const output = { status: "completed", exitCode: 0, stderr: "", stdout: "AB" };
    assert.deepEqual(await workflow("write-run", replace), saved);
    assert.deepEqual(await workflow("append-run", append), output);
    assert.deepEqual(await workflow("append-run", append), output);
    assert.deepEqual(await workflow("write-run", replace), saved);
    await assert.rejects(workflow("different-run", append), /different workflow run/u);
    await assert.rejects(
      workflow("append-run", () =>
        executeBash({ command: "printf C >> ledger.txt" }, caller("bash", "append")),
      ),
      /different payload/u,
    );
    assert.equal(await text(), "AB");
  },
);
assert(state !== undefined);
if (fixtureMode === "reopen")
  await provider.implementation.onSessionEnd(identity, state, { reason: "completed" });
