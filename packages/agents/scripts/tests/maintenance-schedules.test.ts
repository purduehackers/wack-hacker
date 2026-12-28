import { expect, test } from "bun:test";
import { join } from "node:path";

// Use separate processes so startup validation runs with real environment strings.
test.each([
  [undefined, undefined],
  ["true", undefined],
  ["false", undefined],
  ["false", "1"],
  ["true", "1"],
] as const)(
  "maintenance and supervisor settings decode %s with SKIP_ENV_VALIDATION=%s",
  (enabled, skip) => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
          import { env } from "./agent/env.ts";
          import cleanup from "./agent/schedules/artifact-cleanup.ts";
          import dispatch from "./agent/schedules/dispatch.ts";

          if (!env.AGENT_MAINTENANCE_ENABLED) {
            const waitUntil = () => { throw Error("Job started on the inactive project"); };
            await dispatch.run({ waitUntil });
            await cleanup.run({ waitUntil });
          }
          console.log(JSON.stringify([env.AGENT_MAINTENANCE_ENABLED, env.BOT_SANDBOX_ENABLED]));
        `,
      ],
      {
        cwd: join(import.meta.dir, "../.."),
        env: {
          AGENT_MAINTENANCE_ENABLED: enabled,
          BOT_SANDBOX_ENABLED: enabled,
          SKIP_ENV_VALIDATION: skip,
          AGENT_INGRESS_SECRET: "agent-fixture",
          BOT_INGRESS_SECRET: "bot-fixture",
          BOT_URL: "https://bot.invalid",
          REDIS_URL: "redis://127.0.0.1:1",
          TURSO_DATABASE_URL: "file::memory:",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString().trim()).toBe(
      JSON.stringify([enabled !== "false", enabled === "true"]),
    );
  },
  15_000,
);
