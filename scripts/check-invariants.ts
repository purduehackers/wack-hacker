/** @fileoverview CI supplies loopback Redis. Local runs can start their own isolated server. */
import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "better-result";

async function verify(url: string) {
  const target = URL.parse(url);
  assert.ok(
    target?.protocol === "redis:" && target.hostname === "127.0.0.1",
    "Use a disposable REDIS_TEST_URL on 127.0.0.1",
  );
  // Include the loopback fixtures that a plain local test run skips without Redis.
  const suites = [
    "./tests/machines",
    "./tests/community",
    "./gateway/community/integrations/socials/recovery.test.ts",
    "./gateway/community/core/phack.test.ts",
    "./tests/artifacts.test.ts",
    "./tests/workspace/native.test.ts",
    "./tests/audit.test.ts",
    "./tests/effect-provider.test.ts",
    "./tests/live-receipt.test.ts",
    "./tests/reminders.test.ts",
    "./tests/gateway.test.ts",
    "./tests/initiative.test.ts",
    "./tests/interactions.test.ts",
    "./tests/ledger.test.ts",
    "./tests/rehearsal.test.ts",
    "./tests/routines-schedule.test.ts",
  ];
  const checks = Bun.spawn([process.execPath, "--no-env-file", "test", ...suites], {
    cwd: join(import.meta.dir, ".."),
    env: { PATH: process.env.PATH, REDIS_TEST_URL: target.href },
    stdout: "inherit",
    stderr: "inherit",
    timeout: 60_000,
  });
  assert.equal(await checks.exited, 0);
}

const result = await Result.tryPromise(async () => {
  const configured = process.env.REDIS_TEST_URL;
  if (configured !== undefined) return verify(configured);

  const executable = Bun.which("redis-server");
  assert.ok(executable, "Install redis-server or supply a disposable loopback REDIS_TEST_URL");
  await using tmp = await mkdtempDisposable(join(tmpdir(), "wack-invariants-"));
  const host = "127.0.0.1";
  const probe = Bun.serve({ hostname: host, port: 0, fetch: () => Response.error() });
  const port = String(probe.port);
  await probe.stop(true);
  const redis = Bun.spawn(
    [executable, "--bind", host, "--port", port, "--save", "", "--appendonly", "no"],
    { cwd: tmp.path, stdout: "pipe", stderr: "inherit", timeout: 75_000 },
  );
  await using _shutdown = {
    async [Symbol.asyncDispose]() {
      redis.kill();
      await redis.exited;
    },
  };
  let logs = "";
  for await (const chunk of redis.stdout) {
    logs += new TextDecoder().decode(chunk);
    if (logs.includes("Ready to accept connections")) {
      return await verify("redis://" + host + ":" + port);
    }
  }
  assert.fail("Failed to start disposable redis-server\n" + logs);
});
if (Result.isError(result)) {
  console.error(result.error.cause);
  process.exitCode = 1;
}
