/** @fileoverview Replay a lost acknowledgement twice in memory. The pilot only receives reads.
 * Usage: bun scripts/check-live-receipt.ts <post> <source thread> '<text>' <unknown|confirmed>
 */
import assert from "node:assert/strict";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { Result } from "better-result";
import { RedisClient } from "bun";
import { Client, REST, Routes } from "discord.js";
import { z } from "zod";

import { ActionStore, type ActionRecord } from "../agent/lib/actions.ts";
import { announcementNonce, bindAnnouncementReader } from "../gateway/announcement-receipts.ts";
import { reconcile } from "../gateway/effect-provider.ts";
import { executeEffect } from "../gateway/effects.ts";
import { botIdentity, guildId, recheckCapability } from "../shared/access.ts";
import { database } from "../shared/database.ts";
import { effectPrompt } from "../shared/effects.ts";
import { discordId } from "../shared/policy.ts";

const bot = "1587315053214965762";
const parent = "1463772489380401310";
const args = z.tuple([
  discordId,
  discordId,
  z.string().min(1).max(1800),
  z.enum(["unknown", "confirmed"]),
]);
const counts = {
  discordReads: 0,
  evidenceReads: 0,
  redisReads: 0,
  approvals: 0,
  inspections: 0,
  replays: 0,
  sends: 0,
  recovered: 0,
  quarantined: 0,
};

/** Explicit columns prevent a schema change from shifting receipt fields into other slots. */
async function fork(receipt: string, local: ReturnType<typeof createClient>) {
  const remote = database();
  assert.ok(remote);
  const fields = `id,session_id,turn_id,call_id,interaction_id,principal_id,provider,tool,
    destination,argument_hash,fingerprint,revision,risk,approver_id,created_at,updated_at,expires_at`;
  const { rows } = await remote.execute({
    sql: `SELECT ${fields} FROM action_records
      WHERE provider = 'discord' AND tool = 'organizer_action' AND risk = 'communication'
      AND destination = ? AND status = 'confirmed' AND provider_receipt = ?
      AND approver_id = principal_id LIMIT 2`,
    args: [parent, receipt],
  });
  remote.close();
  const [row] = rows;
  assert.ok(row && rows.length === 1);
  for (const name of ["0004_operations", "0008_effects"])
    await local.executeMultiple(
      await Bun.file(join(import.meta.dir, "../migrations", name + ".sql")).text(),
    );
  await local.execute({
    sql: `INSERT INTO action_records (${fields},status) VALUES (${Array.from(row, () => "?").join(",")},'unknown')`,
    args: Array.from(row),
  });
  const id = z.hash("sha256").safeParse(row.id).data;
  assert.ok(id);
  const result = await new ActionStore(local).read(id);
  assert.ok(
    Result.isOk(result) && result.value.status === "unknown" && !result.value.providerReceipt,
  );
  counts.approvals++;
  return result.value;
}

function noSend(): never {
  counts.sends++;
  assert.fail("Unexpected send");
}

/** Both the gateway and provider lose write access even if a future change attempts a retry. */
function reader(token: string, post: string) {
  const rest = new REST({ handlerSweepInterval: 0, hashSweepInterval: 0 });
  const client = new Client<true>({
    intents: [],
    rest: {
      async makeRequest(url, options) {
        if (options.method !== "GET") return noSend();
        const endpoint = URL.parse(url);
        assert.ok(endpoint?.origin === "https://discord.com");
        const response = await rest.options.makeRequest(url, { ...options, redirect: "error" });
        assert.ok(response.status === 200);
        counts.discordReads++;
        if (
          counts.inspections &&
          (endpoint.pathname.endsWith(Routes.channelMessages(parent)) ||
            endpoint.pathname.endsWith(Routes.channelMessage(parent, post)))
        )
          counts.evidenceReads++;
        return response;
      },
    },
  });
  client.rest.setToken(token);
  return client;
}

async function evidence(client: Client<true>, record: ActionRecord, input: z.output<typeof args>) {
  const [post, thread, content] = input;
  const identity = botIdentity.safeParse(await client.rest.get(Routes.user())).data;
  assert.ok(identity?.id === bot);
  const ready = await Result.tryPromise(async () => {
    Object.assign(client, { user: await client.users.fetch(bot) });
    await client.guilds.fetch(guildId);
  });
  assert.ok(Result.isOk(ready));
  const source = z.object({
    channel_id: z.literal(parent),
    author: z.object({ id: z.literal(record.principalId) }),
  });
  assert.ok(source.safeParse(await client.rest.get(Routes.channelMessage(parent, thread))).success);
  const original = z.object({
    id: z.literal(post),
    channel_id: z.literal(parent),
    content: z.literal(content),
    author: botIdentity.extend({ id: z.literal(bot) }),
    edited_timestamp: z.never().nullish(),
    webhook_id: z.never().nullish(),
  });
  assert.ok(original.safeParse(await client.rest.get(Routes.channelMessage(parent, post))).success);
}

async function replay(
  client: Client<true>,
  store: ActionStore,
  record: ActionRecord,
  input: z.output<typeof args>,
) {
  const [post, thread, content, expected] = input;
  const job = {
    parent,
    channel: parent,
    source: thread,
    thread,
    owner: record.principalId,
    organizer: true,
    at: record.createdAt,
    phase: "running",
    session: record.sessionId,
    turn: record.turnId,
  } as const;
  const dispatch = { kind: "announce", content } as const;
  const card = {
    id: record.id,
    capability: "organization.write",
    review: "requester",
    text: effectPrompt(parent, dispatch),
    dispatch,
    expiresAt: record.expiresAt,
  } as const;
  const completed = await executeEffect(client, job, card, async () => true, {
    store,
    check: recheckCapability,
    send: noSend,
    async inspect(...params) {
      counts.inspections++;
      return reconcile(...params);
    },
  });
  assert.ok(completed);
  const after = await store.read(record.id);
  assert.ok(Result.isOk(after) && after.value.status === expected);
  if (expected === "confirmed") {
    assert.ok(after.value.providerReceipt === "discord:message:" + post);
    counts.recovered++;
  } else {
    assert.ok(!after.value.providerReceipt);
    counts.quarantined++;
  }
  counts.replays++;
}

const result = await Result.tryPromise(async () => {
  const input = args.safeParse(Bun.argv.slice(2)).data;
  const { DISCORD_BOT_CLIENT_ID, DISCORD_BOT_TOKEN, REDIS_URL } = process.env;
  assert.ok(input && DISCORD_BOT_CLIENT_ID === bot && DISCORD_BOT_TOKEN && REDIS_URL);
  using cleanup = new DisposableStack();
  const local = createClient({ url: "file::memory:" });
  cleanup.defer(() => local.close());
  const record = await fork("discord:message:" + input[0], local);
  const client = reader(DISCORD_BOT_TOKEN, input[0]);
  await using _close = { [Symbol.asyncDispose]: () => client.destroy() };
  await evidence(client, record, input);
  const redis = new RedisClient(REDIS_URL);
  cleanup.defer(() => redis.close());
  bindAnnouncementReader(client, {
    async read(key) {
      assert.ok(key === "announcement:" + announcementNonce(record.id));
      const raw = await redis.get("{wack:" + bot + "}:pending:done:state:" + key);
      counts.redisReads++;
      return raw ?? undefined;
    },
  });
  for (let pass = 0; pass < 2; pass++) await replay(client, new ActionStore(local), record, input);
  assert.ok(!counts.sends && counts.inspections === (input[3] === "confirmed" ? 1 : 2));
  assert.equal(counts.redisReads, counts.inspections);
  assert.equal(counts.evidenceReads, counts.inspections);
});
console.info("Trial", JSON.stringify({ ...counts, failures: Number(Result.isError(result)) }));
if (Result.isError(result)) process.exitCode = 1;
