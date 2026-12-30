/** @fileoverview Replay the Paint handoff traces through the Discord writer and real Redis. */

import { expect, test } from "bun:test";

import { fixture } from "@wack/verification/redis.ts";
import { panic, Result } from "better-result";
import { Client, type MessageCreateOptions } from "discord.js";
import { z } from "zod";

import { Interactions } from "../../gateway/interactions.ts";
import { Ledger } from "../../gateway/ledger.ts";
import { paintRecord, pendingCard, type PaintRecord } from "../../gateway/paint.ts";
import type { Settings } from "../../gateway/settings.ts";
import type { Running } from "../../gateway/work.ts";
import type { Approval } from "../../lib/wire.ts";
import { handoff } from "../../verification/traces.ts";

const thread = "100000000000000003";
const messageId = "100000000000000001";
const job: Running = {
  phase: "running",
  source: "100000000000000002",
  owner: "100000000000000004",
  parent: "100000000000000005",
  channel: thread,
  thread,
  organizer: true,
  at: 100,
  session: "session",
  turn: "turn",
};
const proposal: Approval = {
  id: "a".repeat(64),
  text: "Verify the project name",
  review: "requester",
  expiresAt: 60_000,
};

async function read(ledger: Ledger) {
  const raw = await ledger.read("review:" + job.source);
  const result = Result.try((): unknown => JSON.parse(raw ?? ""));
  const card = z.object({ paint: paintRecord }).safeParse(Result.isOk(result) ? result.value : raw);
  return card.success ? card.data.paint : panic("Expected a durable review card");
}

/** Interrupt authorization or the return of an accepted send before its acknowledgement. */
function transfer(box: ReturnType<typeof fixture>, afterSend: boolean) {
  const first = new Ledger(box.redis, box.namespace);
  const second = new Ledger(box.redis, box.namespace);
  const client = new Client<true>({ intents: [] });
  Object.assign(client, { user: { username: "Wack Devver" } });
  const config: Settings = {
    DISCORD_BOT_CLIENT_ID: "100000000000000006",
    DISCORD_BOT_TOKEN: "fixture",
    DISCORD_CHANNEL_IDS: [job.parent],
    REDIS_URL: box.url,
    EVE_SERVICE_URL: "http://127.0.0.1:3000",
    AGENT_INGRESS_SECRET: crypto.randomUUID(),
  };
  const claims: PaintRecord[] = [];
  const posts: MessageCreateOptions[] = [];
  const copies = new Set<MessageCreateOptions["nonce"]>();
  let writer = 1;
  const trace: ReturnType<typeof handoff> = [
    { state: { phase: pendingCard(proposal.id).phase, writer, renderer: 0, copies: 0 } },
  ];
  function observe(action: string, phase: string) {
    trace.push({ action, state: { phase, writer, renderer: claims.length, copies: copies.size } });
  }
  async function takeover(phase: string) {
    await box.redis.expire(box.lease, 0);
    if (!(await second.acquire())) return panic("The successor failed to acquire the lease");
    writer = 2;
    observe("Handoff", phase);
  }
  const channel = {
    id: thread,
    isSendable: () => true,
    async send(payload: MessageCreateOptions) {
      posts.push(payload);
      copies.add(payload.nonce);
      observe("Send", "sent");
      if (afterSend && writer === 1) await takeover("sent");
      return { id: messageId };
    },
  };
  Object.assign(client.channels, { fetch: async (id: string) => id === thread && channel });
  function render(ledger: Ledger, now: number) {
    const worker = new Interactions(
      client,
      config,
      ledger,
      async () => {
        const row = await read(ledger);
        claims.push(row);
        observe(ledger === first ? "Claim" : "Reclaim", row.phase);
        if (!afterSend && ledger === first) await takeover(row.phase);
        return true;
      },
      () => now,
    );
    return worker.sync(job, proposal, 1);
  }
  return {
    first,
    second,
    render,
    trace,
    posts,
    claims,
    observe,
    async [Symbol.asyncDispose]() {
      await client.destroy();
    },
  };
}

for (const afterSend of [false, true]) {
  const boundary = afterSend ? "after Discord accepts the send" : "during authorization";
  test.skipIf(!process.env.REDIS_TEST_URL)("a writer loses the lease " + boundary, async () => {
    await using box = fixture();
    await using run = transfer(box, afterSend);
    const { first, second, render, claims, posts } = run;
    expect(await first.acquire()).toBe(true);
    expect(await first.admit(job.source, JSON.stringify(job))).toBe(true);
    expect(await render(first, 100)).toBe(false);
    expect(await first.renew()).toBe(false);
    expect(posts).toHaveLength(Number(afterSend));
    expect(claims[0]).toEqual(await read(second));
    expect(await render(second, 15_099)).toBe(false);
    expect(claims[0]).toEqual(await read(second));
    expect(await render(second, 15_100)).toBe(true);
    expect(claims[1]?.claim).not.toBe(claims[0]?.claim);
    expect(claims[1]).toMatchObject({ attempt: 100, claimedAt: 15_100 });
    const applied = await read(second);
    expect(applied).toMatchObject({ phase: "applied", messageId, appliedRevision: 1 });
    run.observe("Acknowledge", applied.phase);
    expect(run.trace).toEqual(handoff(afterSend));
    expect(posts).toHaveLength(afterSend ? 2 : 1);
    for (const payload of posts) {
      expect(JSON.stringify(payload.components)).toContain(
        "Allow Wack Devver to verify the project name?",
      );
      expect(payload).toMatchObject({ nonce: "a" + proposal.id.slice(0, 24), enforceNonce: true });
    }
  });
}
