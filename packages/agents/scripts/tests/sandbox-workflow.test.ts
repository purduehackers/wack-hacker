import { expect, test } from "bun:test";
import { join } from "node:path";

// Import Eve in a fresh process with isolated fixture settings.
test("root and specialist agents restrict durable workspace changes to organizers", () => {
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", join(import.meta.dir, "sandbox-tool-selection.ts")],
    {
      env: {
        AGENT_INGRESS_SECRET: "agent-fixture",
        BOT_INGRESS_SECRET: "bot-fixture",
        BOT_URL: "https://bot.invalid",
        REDIS_URL: "redis://127.0.0.1:1",
        TURSO_DATABASE_URL: "file::memory:",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(Number(child.stdout.toString())).toBe(15);
}, 20_000);
