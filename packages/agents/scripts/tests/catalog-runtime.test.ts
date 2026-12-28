/** @fileoverview Isolate provider credentials, environment validation and process-wide storage mocks. */
import { expect, test } from "bun:test";
import { join } from "node:path";

function probe(name: "discovery" | "approval") {
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", join(import.meta.dir, `fixtures/catalog-${name}.ts`)],
    {
      env: {
        AGENT_INGRESS_SECRET: "agent-fixture",
        BOT_INGRESS_SECRET: "bot-fixture",
        BOT_URL: "https://bot.invalid",
        DISCORD_BOT_TOKEN: name === "approval" ? "offline" : undefined,
        REDIS_URL: "redis://127.0.0.1:1",
        TURSO_DATABASE_URL: "file::memory:",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return child.stdout.toString().trim();
}

test("Eve resolves the same operations and skills through the root and each authorized specialist", () => {
  expect(probe("discovery").split("\n")).toEqual([
    "admin 726 132",
    "organizer 666 121",
    "public 6 3",
    "anonymous 0 0",
    "delegated 0 0",
  ]);
}, 35_000);

test("root catalog checks post ownership, budgets and second-party approvals at execution", () => {
  expect(probe("approval")).toBe("catalog approvals verified");
}, 35_000);
