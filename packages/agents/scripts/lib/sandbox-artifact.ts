/**
 * @fileoverview The bundle checker copies this probe into an isolated Node server.
 * Import only Node built-ins and packages that the deployed server must supply.
 */
import assert from "node:assert/strict";

import { Bash, InMemoryFs } from "just-bash";

const root = URL.parse(".", import.meta.url);
assert(root, "Probe URL must resolve inside the bundle");
assert(
  import.meta.resolve("just-bash").startsWith(root.href),
  "just-bash must resolve inside the server",
);

const fs = new InMemoryFs();
await fs.mkdir("/workspace");
const shell = new Bash({
  fs,
  cwd: "/workspace",
  env: { HOME: "/home/wack" },
  executionLimitProfile: "hardened",
  python: true,
  javascript: true,
});

// Both engines locate workers at runtime. A successful import alone cannot verify the assets.
for (const [command, expected] of [
  [
    `python3 -c 'import json, datetime; print(json.dumps([datetime.date(2026, 10, 19).isoformat(), 7]))'`,
    '["2026-10-19", 7]\n',
  ],
  [`js-exec -c 'console.log(String(BigInt(123) * 2n))'`, "246\n"],
] as const) {
  const result = await shell.exec(command);
  assert.equal(result.exitCode, 0, `${command} failed: ${result.stderr}`);
  assert.equal(result.stdout, expected);
}
console.log(JSON.stringify({ runtime: process.version, engines: ["CPython/WASM", "QuickJS"] }));
