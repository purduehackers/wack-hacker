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
import { approver, effects, member, privateRoom, role } from "./tools/effects.ts";
import { decision, project, reviewer, secondSource } from "./tools/review.ts";

const bot = "100000000000000019";

/** Route Discord reads to loopback while retaining the real membership and permission checks. */
function discordFixture(revoked: string) {
  const { parent, owner } = reviewer;
  const paths = new Map<string, unknown>([
    ["/users/@me", { id: bot, bot: true }],
    [
      "/guilds/" + guildId + "/scheduled-events",
      [
        {
          id: "100000000000000077",
          guild_id: guildId,
          name: "Hack Night 7.13",
          privacy_level: 2,
          channel_id: wireNull,
          entity_id: wireNull,
          entity_type: 3,
          entity_metadata: wireNull,
          status: 1,
          scheduled_start_time: "2027-01-16T01:00:00.000Z",
          scheduled_end_time: wireNull,
          description: "private",
          user_count: 14,
        },
      ],
    ],
    ["/guilds/" + guildId + "/members/" + owner, { user: { id: owner }, roles: [organizerRole] }],
    [
      "/guilds/" + guildId + "/members/" + approver,
      { user: { id: approver }, roles: [organizerRole] },
    ],
    // A recipient with organizer access still cannot approve their own grant.
    ["/guilds/" + guildId + "/members/" + member, { user: { id: member }, roles: [organizerRole] }],
    ["/guilds/" + guildId + "/members/" + bot, { user: { id: bot, bot: true }, roles: [] }],
    [
      "/guilds/" + guildId + "/roles",
      [
        { id: guildId, permissions: "66560" },
        { id: organizerRole, permissions: "0" },
      ],
    ],
    [
      "/channels/" + project.parent,
      { id: project.parent, type: 0, guild_id: guildId, permission_overwrites: [] },
    ],
  ]);
  for (const id of [parent, privateRoom])
    paths.set("/channels/" + id, {
      id,
      type: 0,
      guild_id: guildId,
      permission_overwrites: [
        { id: guildId, type: 0, deny: "1024", allow: "0" },
        { id: organizerRole, type: 0, deny: "0", allow: "1024" },
        { id: bot, type: 1, deny: "0", allow: "1024" },
      ],
    });
  const privateThreads = effects.map(({ thread }) => ({ thread, parent: privateRoom }));
  const question = { thread: "100000000000000081", parent: privateRoom };
  const chart = { thread: "100000000000000083", parent: privateRoom };
  for (const room of [reviewer, project, question, chart, ...privateThreads])
    paths.set("/channels/" + room.thread, {
      id: room.thread,
      type: 11,
      guild_id: guildId,
      parent_id: room.parent,
    });
  for (const scope of [reviewer, project]) {
    for (const id of [scope.source, secondSource(scope.organizer)])
      paths.set("/channels/" + scope.thread + "/messages/" + id, {
        id,
        channel_id: scope.thread,
        author: { id: owner },
        type: 0,
        edited_timestamp: wireNull,
        content: decision,
      });
  }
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

/** A rejection retires its proposal and retains the decision alongside the approved receipt. */
async function receipts(db: Client, destination: string) {
  const scope = {
    tool: "review_memory",
    approver_id: reviewer.owner,
    destination,
  };
  const [memories, actions, reviews] = await db.batch(
    [
      {
        sql: "SELECT status,content FROM memories WHERE thread_id=? ORDER BY status",
        args: [destination],
      },
      {
        sql: "SELECT tool, status, approver_id, destination FROM action_records WHERE destination=? ORDER BY status",
        args: [destination],
      },
      {
        sql: `SELECT reviewer_id, decision FROM memory_reviews r JOIN action_records a
      ON a.id=r.action_id WHERE a.destination=? AND ((a.provider_receipt=r.action_id AND a.status='confirmed')
      OR (a.provider_receipt IS NULL AND a.status='denied')) ORDER BY decision`,
        args: [destination],
      },
    ],
    "read",
  );
  assert.deepEqual(memories?.rows, [
    { status: "rejected", content: "[removed]" },
    { status: "revoked", content: "[removed]" },
  ]);
  assert.deepEqual(actions?.rows, [
    ...Array.from({ length: 4 }, () => ({ ...scope, status: "confirmed" })),
    { ...scope, status: "denied" },
    { ...scope, status: "invalidated", approver_id: wireNull },
    { ...scope, status: "invalidated", approver_id: wireNull },
  ]);
  assert.deepEqual(reviews?.rows, [
    { reviewer_id: reviewer.owner, decision: "approve" },
    { reviewer_id: reviewer.owner, decision: "dispute" },
    { reviewer_id: reviewer.owner, decision: "reject" },
    { reviewer_id: reviewer.owner, decision: "resolve" },
    { reviewer_id: reviewer.owner, decision: "revoke" },
  ]);
}

/** Check the committed audit trail after Eve exits, including unanswered provider requests. */
async function effectReceipts(db: Client) {
  const operations = await db.execute({
    sql: `SELECT risk, status, approver_id FROM action_records
      WHERE provider='discord' AND tool='organizer_action' AND principal_id=? AND destination=?
      ORDER BY risk, status`,
    args: [reviewer.owner, privateRoom],
  });
  assert.deepEqual(operations.rows, [
    { risk: "communication", status: "confirmed", approver_id: reviewer.owner },
    { risk: "communication", status: "denied", approver_id: reviewer.owner },
    { risk: "high-impact", status: "confirmed", approver_id: approver },
    { risk: "write", status: "unknown", approver_id: reviewer.owner },
  ]);
  const reminders = await db.execute({
    sql: `SELECT a.status, v.message, v.revision FROM action_records a
      LEFT JOIN reminder_versions v ON v.action_id=a.id
      WHERE a.provider='reminders' AND a.tool='reminder' AND a.principal_id=? AND a.destination=?
      ORDER BY a.status`,
    args: [reviewer.owner, privateRoom],
  });
  assert.deepEqual(reminders.rows, [
    { status: "confirmed", message: "Bring the badge printer.", revision: 1 },
    { status: "denied", message: wireNull, revision: wireNull },
  ]);
}

/** Simulate losing the worker after the approval commits and before Eve sees the response. */
async function interruptApproval(cwd: string) {
  const file = join(cwd, "agent/lib/interactions.ts");
  const source = await Bun.file(file).text();
  const marker = "if (Result.isError(saved)";
  const interrupted = source.replace(
    marker,
    `if (Result.isOk(saved) &&
         (saved.value.provider !== "discord" || saved.value.risk === "high-impact") &&
         ["authorized","denied"].includes(saved.value.status))
       return new Response("Interrupted", { status: 503 });\n` + marker,
  );
  assert.notEqual(interrupted, source);
  await Bun.write(file, interrupted);
}

/** Both Discord credentials and the calendar bearer must stay on loopback during evaluation. */
async function stubDiscord(cwd: string, origin: string) {
  for (const file of ["shared/discord-members.ts", "agent/lib/calendar.ts"]) {
    const path = join(cwd, file);
    const original = await Bun.file(path).text();
    assert(original.includes("https://discord.com/api/v10"));
    const stub = original.replace("https://discord.com/api/v10", origin);
    const loopback =
      file === "agent/lib/calendar.ts"
        ? stub.replace(
            "z.url({ protocol: /^https$/u })",
            "z.literal(" + JSON.stringify(origin + "/eve/v1/calendar") + ")",
          )
        : stub;
    await Bun.write(path, loopback);
  }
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
  await cp(join(import.meta.dir, "tools/effects.ts"), join(cwd, "scripts/tools/effects.ts"));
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
  await stubDiscord(cwd, rest.url.origin);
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
      DISCORD_MCP_TOKEN: "a".repeat(64),
      DISCORD_MCP_URL: rest.url.origin + "/eve/v1/calendar",
      DISCORD_CHANNEL_IDS: [reviewer.parent, project.parent, privateRoom].join(","),
      ORGANIZER_CHANNEL_IDS: [reviewer.parent, privateRoom].join(","),
      WACK_GRANT_ROLE_IDS: role,
      WACK_ROUTINES: JSON.stringify({ [privateRoom]: { revision: 1, routines: ["reminder"] } }),
      WACK_MEMORY_REVIEW: "1",
      EVAL_REVOKED_MARKER: revoked,
      WACK_CHANNEL_POLICY: JSON.stringify({
        [privateRoom]: {
          environment: "organizer",
          initiative: "assist",
          memory: "ephemeral",
          capabilities: ["public.read", "public.create", "organization.read", "organization.write"],
          cooldownSeconds: 600,
          dailyBudget: 3,
        },
        [project.parent]: {
          environment: "project",
          initiative: "off",
          memory: "project",
          capabilities: ["memory.review", "memory.propose"],
          cooldownSeconds: 0,
          dailyBudget: 0,
        },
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
  await receipts(db, reviewer.thread);
  await receipts(db, project.thread);
  await effectReceipts(db);
});
if (Result.isError(result)) {
  console.error(result.error.cause);
  process.exitCode = 1;
}
