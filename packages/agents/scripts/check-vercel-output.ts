/** @fileoverview Verify the Vercel route aliases, schedules and isolated Node function. */
import assert from "node:assert/strict";
import { cp, mkdtempDisposable, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EXECUTION_PROBE_ROUTE } from "@repo/shared/conversations";
import { messageOf } from "@repo/shared/errors";
import { WIRE_ROUTES } from "@repo/shared/wire";
import { Result } from "better-result";
import { z } from "zod";

const output = join(import.meta.dir, "../.vercel/output");
const server = join(output, "functions/__server.func");
const tasks = join(output, "functions/_vercel/tasks.func");
const routes = [EXECUTION_PROBE_ROUTE, ...Object.values(WIRE_ROUTES)];
const schedule = {
  "eve.artifact-cleanup": "30 8 * * *",
  "eve.bot-supervisor": "*/5 * * * *",
  "eve.buffer-snapshots": "0 9 * * *",
  "eve.dispatch": "* * * * *",
};
const manifest = z.object({
  version: z.literal(3),
  routes: z.array(z.object({ dest: z.string().optional(), src: z.string().optional() })),
  schedules: z.record(
    z.string(),
    z.object({ schedule: z.string(), function: z.literal("_vercel/tasks") }),
  ),
});
const nodeFunction = z.object({
  runtime: z.literal("nodejs24.x"),
  handler: z.literal("index.mjs"),
});

const outcome = await Result.tryPromise(async () => {
  const redis = z
    .url({ protocol: /^redis$/u, hostname: /^127\.0\.0\.1$/u })
    .safeParse(process.env["REDIS_TEST_URL"]);
  assert.ok(redis.success, "Set REDIS_TEST_URL to disposable loopback Redis");
  const config = manifest.safeParse(await Bun.file(join(output, "config.json")).json());
  assert.ok(config.success, config.error?.message);
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(config.data.schedules).map(([id, job]) => [id, job.schedule]),
    ),
    schedule,
  );
  const trigger = nodeFunction
    .extend({
      environment: z.object({ NITRO_VERCEL_SCHEDULES_FUNCTION: z.literal("1") }),
      experimentalTriggers: z.array(z.object({ type: z.literal("schedule/v1beta") })).nonempty(),
    })
    .safeParse(await Bun.file(join(tasks, ".vc-config.json")).json());
  assert.ok(trigger.success, trigger.error?.message);
  assert.ok(await Bun.file(join(tasks, "index.mjs")).exists());
  const fn = nodeFunction.safeParse(await Bun.file(join(server, ".vc-config.json")).json());
  assert.ok(fn.success, fn.error?.message);
  const root = await realpath(server);
  const aliases = new Map(config.data.routes.map((entry) => [entry.dest, entry.src]));
  assert.deepEqual(
    new Set([...aliases.keys()].filter((path) => path?.startsWith("/discord/"))),
    new Set(routes),
  );
  for (const path of routes) {
    const src = aliases.get(path);
    assert.ok(src && new RegExp(src, "u").test(path), path);
    assert.equal(await realpath(join(output, "functions", path + ".func")), root, path);
  }

  // The Vercel preset bundles its own Workflow adapter. An unused address has no hook.
  const lookups: string[] = [];
  using workflow = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = URL.parse(request.url);
      const operation = url?.searchParams.has("token") ? url.pathname : "missing hook token";
      lookups.push(request.method + " " + operation);
      return Response.json({ message: "No session" }, { status: 404 });
    },
  });
  const node = Bun.which("node");
  assert.ok(node);
  await using dir = await mkdtempDisposable(join(tmpdir(), "wack-vercel-"));
  await cp(server, dir.path, { recursive: true, verbatimSymlinks: true });
  const probe = join(import.meta.dir, "lib/vercel-function.ts");
  const offline = join(import.meta.dir, "tests/offline-gateway.ts");
  const child = Bun.spawn([node, "--import", offline, probe, ...routes], {
    cwd: dir.path,
    stderr: "inherit",
    stdout: "inherit",
    timeout: 20_000,
    env: {
      HOME: dir.path,
      VERCEL: "1",
      VERCEL_ENV: "preview",
      VERCEL_PROJECT_ID: "prj_local",
      VERCEL_DEPLOYMENT_ID: "dpl_local",
      VERCEL_WORKFLOW_SERVER_URL: workflow.url.origin,
      REDIS_URL: redis.data,
      AGENT_INGRESS_SECRET: crypto.randomUUID(),
      AGENT_MAINTENANCE_ENABLED: "false",
      BOT_INGRESS_SECRET: crypto.randomUUID(),
      BOT_URL: workflow.url.origin,
      TURSO_DATABASE_URL: "file:" + join(dir.path, "test.db"),
    },
  });
  const status = await child.exited;
  assert.equal(status, 0, "Vercel function failed, observed calls " + lookups.join(", "));
  assert.deepEqual([...new Set(lookups)], ["GET /api/v2/hooks/by-token"]);
});
if (Result.isError(outcome)) {
  console.error("Vercel function check failed", messageOf(outcome.error.cause));
  process.exitCode = 1;
} else
  console.info(
    "Verified Vercel Node function, Discord authentication, deployment probe and schedules",
  );
