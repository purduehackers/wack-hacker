/** @fileoverview Run the Discord channel in a disposable Eve project with no provider credentials. */
import assert from "node:assert/strict";
import { cp, mkdtempDisposable, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { type Client, createClient } from "@libsql/client";
import { Result } from "better-result";

import { guildId, organizerRole } from "../shared/access.ts";
import { wireNull } from "../shared/wire.ts";
import { migrate } from "./migrate.ts";
import { decision, reviewer } from "./tools/review.ts";

const bot = "100000000000000019";

/** Route Discord reads to loopback while retaining the real membership and permission checks. */
function discordFixture(revoked: string) {
  const { parent, thread, owner } = reviewer;
  const paths = new Map([
    ["/users/@me", { id: bot, bot: true }],
    ["/guilds/" + guildId + "/members/" + owner, { user: { id: owner }, roles: [organizerRole] }],
    ["/guilds/" + guildId + "/members/" + bot, { user: { id: bot, bot: true }, roles: [] }],
    [
      "/guilds/" + guildId + "/roles",
      [
        { id: guildId, permissions: "66560" },
        { id: organizerRole, permissions: "0" },
      ],
    ],
    [
      "/channels/" + parent,
      {
        id: parent,
        type: 0,
        guild_id: guildId,
        permission_overwrites: [
          { id: guildId, type: 0, deny: "1024", allow: "0" },
          { id: organizerRole, type: 0, deny: "0", allow: "1024" },
          { id: bot, type: 1, deny: "0", allow: "1024" },
        ],
      },
    ],
    ["/channels/" + thread, { id: thread, type: 11, guild_id: guildId, parent_id: parent }],
    [
      "/channels/" + thread + "/messages/" + reviewer.source,
      {
        id: reviewer.source,
        channel_id: thread,
        author: { id: owner },
        type: 0,
        edited_timestamp: wireNull,
        content: decision,
      },
    ],
  ] as const);
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = URL.parse(request.url)?.pathname;
      if (path?.endsWith("/members/" + owner) && (await Bun.file(revoked).exists()))
        return Response.json({ user: { id: owner }, roles: [] });
      const data = path && paths.get(path);
      if (request.method !== "GET" || !data)
        return new Response("Missing fixture", { status: 404 });
      return Response.json(data);
    },
  });
}

/** Cancellation, revocation and denial must leave only the approved operation's receipt. */
async function receipts(db: Client) {
  const scope = {
    tool: "review_memory",
    approver_id: reviewer.owner,
    destination: reviewer.thread,
  };
  const [memories, actions, reviews] = await db.batch(
    [
      "SELECT status FROM memories",
      "SELECT tool, status, approver_id, destination FROM action_records ORDER BY status",
      `SELECT reviewer_id, decision FROM memory_reviews r JOIN action_records a
      ON a.id=r.action_id AND a.provider_receipt=r.action_id AND a.status='confirmed'`,
    ],
    "read",
  );
  assert.deepEqual(memories?.rows, [{ status: "verified" }]);
  assert.deepEqual(actions?.rows, [
    { ...scope, status: "confirmed" },
    { ...scope, status: "denied" },
    { ...scope, status: "invalidated", approver_id: wireNull },
    { ...scope, status: "invalidated", approver_id: wireNull },
  ]);
  assert.deepEqual(reviews?.rows, [{ reviewer_id: reviewer.owner, decision: "approve" }]);
}

/** Simulate losing the worker after the approval commits and before Eve sees the response. */
async function interruptApproval(cwd: string) {
  const file = join(cwd, "agent/lib/interactions.ts");
  const source = await Bun.file(file).text();
  const marker = "if (Result.isError(saved) ||";
  const interrupted = source.replace(
    marker,
    'if (Result.isOk(saved) && saved.value.status === "authorized") return new Response("Interrupted", { status: 503 });\n' +
      marker,
  );
  assert.notEqual(interrupted, source);
  await Bun.write(file, interrupted);
}

const result = await Result.tryPromise(async () => {
  const root = join(import.meta.dir, "..");
  await using scratch = await mkdtempDisposable(join(tmpdir(), "wack-discord-"));
  const cwd = scratch.path;
  for (const item of ["agent", "shared", "package.json"]) {
    await cp(join(root, item), join(cwd, item), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(cwd, "node_modules"), "dir");
  await cp(join(import.meta.dir, "agent.ts"), join(cwd, "agent/agent.ts"));
  await cp(join(import.meta.dir, "tools/probe.ts"), join(cwd, "agent/tools/probe.ts"));
  for (const file of ["discord.eval.ts", "evals.config.ts", "tools/review.ts"]) {
    await cp(join(import.meta.dir, file), join(cwd, "evals", file));
  }
  const url = pathToFileURL(join(cwd, "approvals.db")).href;
  const db = createClient({ url });
  using _cleanup = { [Symbol.dispose]: () => db.close() };
  await migrate(db);
  await interruptApproval(cwd);
  const revoked = join(cwd, "revoked");
  using rest = discordFixture(revoked);
  const access = join(cwd, "shared/access.ts");
  const original = await Bun.file(access).text();
  const stub = original.replace("https://discord.com/api/v10", rest.url.origin);
  assert.notEqual(stub, original);
  await Bun.write(access, stub);
  // Only the disposable project may use the local file transport.
  await Bun.write(
    join(cwd, "shared/database.ts"),
    `import { createClient } from "@libsql/client";
     const client = createClient({url: ${JSON.stringify(url)}});
     export function database() { return client; }`,
  );

  const selector = join(cwd, "agent/sandbox.ts");
  const source = await Bun.file(selector).text();
  const opened = join(cwd, "workspace-opened");
  // Observe prewarming too. A background startup failure can leave the reply intact.
  const watched = source.replace(
    "() => environment.open()",
    "async () => { await writeFile(" +
      JSON.stringify(opened) +
      ',"opened"); return environment.open(); }',
  );
  assert.notEqual(watched, source);
  await Bun.write(selector, 'import {writeFile} from "node:fs/promises";\n' + watched);
  const child = Bun.spawn([process.execPath, "--no-env-file", "run", "eve", "eval"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      EVE_TELEMETRY_DISABLED: "1",
      AGENT_INGRESS_SECRET: crypto.randomUUID(),
      DISCORD_BOT_CLIENT_ID: bot,
      DISCORD_BOT_TOKEN: "offline",
      DISCORD_CHANNEL_IDS: reviewer.parent,
      ORGANIZER_CHANNEL_IDS: reviewer.parent,
      WACK_MEMORY_REVIEW: "1",
      EVAL_REVOKED_MARKER: revoked,
      WACK_CHANNEL_POLICY: JSON.stringify({
        [reviewer.parent]: {
          environment: "organizer",
          initiative: "off",
          memory: "review",
          capabilities: ["memory.review", "memory.propose"],
          cooldownSeconds: 0,
          dailyBudget: 0,
        },
      }),
    },
    stdout: "inherit",
    stderr: "inherit",
    timeout: 60_000,
  });
  assert.equal(await child.exited, 0);

  assert.equal(await Bun.file(opened).exists(), false, "Unexpected workspace access");
  await receipts(db);
});
if (Result.isError(result)) {
  console.error(result.error.cause);
  process.exitCode = 1;
}
