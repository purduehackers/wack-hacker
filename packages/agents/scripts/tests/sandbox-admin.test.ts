import { expect, test } from "bun:test";
import { join } from "node:path";

test("the sandbox launcher loads the Vercel SDK before validating credentials", () => {
  // Exercise the package command without inheriting credentials or contacting Redis or Vercel.
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "run", "sandbox", "list"], {
    cwd: join(import.meta.dir, "../.."),
    env: { PATH: process.env["PATH"] },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const error = child.stderr.toString();
  expect(child.exitCode, error).toBe(1);
  expect(error).toContain(
    "Missing or invalid configuration: REDIS_URL, VERCEL_TOKEN, VERCEL_TEAM_ID, VERCEL_PROJECT_ID",
  );
}, 15_000);
