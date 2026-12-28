/**
 * @fileoverview Run a compiled Eve deployment with its own local Workflow directory.
 * Restarts reuse that directory and origin so the gateway can check stored ownership.
 */
import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";

import { EXECUTION_PROBE_ROUTE, type ExecutionIdentity } from "@repo/shared/conversations";
import { WIRE_ROUTES } from "@repo/shared/wire";
import { Result } from "better-result";

import type { ExecutionTarget } from "../src/agent/execution-targets.ts";

const loopback = "127.0.0.1";

export interface LocalAgent {
  target: ExecutionTarget;
  cwd: string;
}

interface OfflineTurn {
  readonly preload: string;
  readonly botUrl: string;
  readonly botSecret: string;
  readonly dbUrl: string;
  readonly dbToken: string;
}

/** Each project gets an isolated Workflow world with a stable origin across restarts. */
export async function localAgent(
  directory: string,
  output: string,
  identity: ExecutionIdentity,
): Promise<LocalAgent> {
  const cwd = join(directory, identity.id);
  const copied = await Result.tryPromise(() =>
    cp(join(output, "server"), join(cwd, "server"), {
      recursive: true,
      verbatimSymlinks: true,
    }),
  );
  assert.ok(Result.isOk(copied), "Build the Eve server at " + output);
  const listener = Bun.serve({ hostname: loopback, port: 0, fetch: () => new Response() });
  const origin = "http://" + loopback + ":" + listener.port;
  await listener.stop(true);
  return {
    cwd,
    target: { identity, origin, enabled: true, capabilities: ["session-affinity-v1"] },
  };
}

async function ready(target: ExecutionTarget, server: Bun.Subprocess) {
  for (let attempt = 0; attempt < 100; attempt++) {
    assert.ok(server.exitCode === null, target.identity.id + " exited during startup");
    const response = await Result.tryPromise(() =>
      fetch(target.origin + EXECUTION_PROBE_ROUTE, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(1_000),
      }),
    );
    if (Result.isOk(response)) {
      assert.equal(response.value.status, 401, "the deployment probe must authenticate the bot");
      return;
    }
    await Bun.sleep(100);
  }
  assert.fail(target.identity.id + " did not start on loopback");
}

/** A child must have no production credentials or maintenance jobs. */
export function startAgent(
  { cwd, target }: LocalAgent,
  config: { secret: string; redisUrl: string; registry: string; fixture?: OfflineTurn },
) {
  const node = Bun.which("node");
  assert.ok(node);
  const { identity, origin } = target;
  const port = URL.parse(origin)?.port;
  assert.ok(port);
  const { fixture } = config;
  const preload = fixture ? ["--import", fixture.preload] : [];
  const server = Bun.spawn([node, ...preload, "server/index.mjs"], {
    cwd,
    stdout: "ignore",
    stderr: "inherit",
    env: {
      HOME: cwd,
      PORT: port,
      NITRO_PORT: port,
      HOST: loopback,
      NITRO_HOST: loopback,
      AGENT_INGRESS_SECRET: config.secret,
      BOT_INGRESS_SECRET: fixture?.botSecret ?? crypto.randomUUID(),
      BOT_URL: fixture?.botUrl ?? origin,
      REDIS_URL: config.redisUrl,
      TURSO_DATABASE_URL: fixture?.dbUrl ?? "file:" + join(cwd, "test.db"),
      TURSO_AUTH_TOKEN: fixture?.dbToken,
      AI_GATEWAY_API_KEY: fixture ? "offline" : undefined,
      VERCEL_PROJECT_ID: identity.projectId,
      AGENT_EXECUTION_ID: identity.id,
      AGENT_EXECUTION_TARGETS: config.registry,
      AGENT_MAINTENANCE_ENABLED: "false",
      BOT_SANDBOX_ENABLED: "false",
    },
  });
  return {
    async check() {
      await ready(target, server);
      for (const route of Object.values(WIRE_ROUTES)) {
        if (
          (route === WIRE_ROUTES.cancel || route === WIRE_ROUTES.welcome) &&
          identity.runtime === "eve-0.31.3"
        )
          continue;
        const response = await Result.tryPromise(() =>
          fetch(origin + route, {
            method: "POST",
            body: "{}",
            redirect: "error",
            signal: AbortSignal.timeout(3_000),
          }),
        );
        assert.ok(Result.isOk(response), "No response from " + identity.id + route);
        assert.equal(response.value.status, 401, identity.id + route);
      }
    },
    async [Symbol.asyncDispose]() {
      server.kill();
      const deadline = setTimeout(() => server.kill("SIGKILL"), 5000);
      await server.exited;
      clearTimeout(deadline);
    },
  };
}
