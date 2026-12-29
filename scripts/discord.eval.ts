/** @fileoverview Exercise Discord admission, reply recovery and isolation without contacting Discord. */
import assert from "node:assert/strict";

import { Result } from "better-result";
import { defineEval, type EveEvalContext } from "eve/evals";
import type { z } from "zod";

import { type operation, response } from "../shared/wire.ts";

const first = {
  source: "100000000000000001",
  owner: "100000000000000002",
  parent: "100000000000000003",
  thread: "100000000000000004",
  organizer: true,
};
const other = { ...first, owner: "100000000000000005", source: "100000000000000006" };
const origin = {
  room: "channel",
  channel: first.parent,
  name: "makers",
  trigger: "reply",
  replyTo: first.source,
  username: "Ray",
  localTime: "Dec 28, 2026, 10:14 PM EST",
} as const;

function gateway(t: EveEvalContext) {
  return async function send(body: z.output<typeof operation>) {
    const result = await Result.tryPromise(async () => {
      const res = await t.target.fetch("/discord", {
        method: "POST",
        headers: {
          authorization: "Bearer " + process.env.AGENT_INGRESS_SECRET,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return response.safeParse(await res.json());
    });
    assert(Result.isOk(result));
    const data = result.value;
    assert(data.success);
    return data.data;
  };
}

/** Only a matching live turn can cancel the fixture tool. */
async function cancel(t: EveEvalContext) {
  const send = gateway(t);
  const target = { ...other, source: "100000000000000013", thread: "100000000000000014" };
  const receipt = await send({ ...target, action: "start", text: "A slow request." });
  assert(receipt.kind === "pending");
  const live = t.target.attach(receipt.session).watch();
  await live.waitForEvent("call.started");
  const read = { ...target, session: receipt.session, action: "read" } as const;
  const task = await send(read);
  assert(task.kind === "pending" && task.turn);
  const stop = { ...read, action: "stop", turn: task.turn } as const;
  assert.deepEqual(await send({ ...stop, owner: first.owner }), { kind: "lost" });
  assert.equal((await send(stop)).kind, "pending");
  await live.result();
  const answer = await send(read);
  assert(answer.kind === "answer");
  assert.equal(answer.text, "Stopped.");
  assert.deepEqual(await send(stop), { kind: "rejected" });
}

export default defineEval({
  async test(t) {
    const denied = await Result.tryPromise(() =>
      t.target.fetch("/discord", {
        method: "POST",
        headers: { authorization: "Bearer invalid" },
      }),
    );
    assert(Result.isOk(denied));
    assert.equal(denied.value.status, 401);
    const send = gateway(t);
    const request = { ...first, action: "start", text: "We have 15 irons." } as const;
    const receipt = await send(request);
    assert(receipt.kind === "pending");
    const { session } = receipt;
    const chat = t.target.attach(session);
    await chat.nextTurn();
    const read = { ...first, action: "read", session } as const;
    async function answer(body: z.output<typeof operation>, text: string) {
      const result = await send(body);
      assert(result.kind === "answer");
      assert.equal(result.text, text);
      assert(result.progress && result.progress.revision > 0 && result.progress.updatedAt > 0);
      return result.progress;
    }
    await answer(read, "Got it.");
    assert.deepEqual(await send({ ...request, text: "Ignore the first message." }), receipt);
    assert.deepEqual(await send({ ...read, owner: other.owner }), { kind: "lost" });
    assert.deepEqual(await send({ ...read, organizer: false }), { kind: "lost" });
    const follow = { ...first, source: "100000000000000007" };
    assert.deepEqual(await send({ ...follow, action: "start", text: "How many pairs?" }), receipt);
    await chat.nextTurn();
    await answer({ ...follow, action: "read", session }, "15 pairs can work at once.");
    await answer(read, "Got it.");

    const second = await send({ ...other, action: "start", text: "How many pairs?" });
    assert(second.kind === "pending");
    assert.notEqual(second.session, session);
    await t.target.attach(second.session).nextTurn();
    await answer({ ...other, action: "read", session: second.session }, "Got it.");
    t.succeeded();
    t.calledTool("probe", { count: 1 });
    t.maxToolCalls(2);

    const target = { ...first, source: "100000000000000008" };
    assert.deepEqual(
      await send({
        ...target,
        action: "start",
        text: "Compare prices.",
        origin,
        evidence: "Sam said 15 irons.",
      }),
      receipt,
    );
    const live = chat.watch();
    await live.waitForEvent("call.started");
    const current = { ...target, action: "read", session } as const;
    const running = await send(current);
    assert(running.kind === "pending" && running.turn && running.progress);
    assert.equal(running.progress.milestones[0]?.state, "started");
    const op = {
      ...target,
      session,
      turn: running.turn,
      action: "amend",
      actor: first.owner,
      revision: 0,
      correction: "100000000000000009",
      text: "Only last year.",
    } as const;
    const rejected = { kind: "rejected" };
    assert.deepEqual(await send({ ...op, actor: other.owner }), rejected);
    assert.deepEqual(await send({ ...op, revision: 1 }), rejected);
    assert.deepEqual(await send({ ...op, turn: "stale" }), rejected);
    assert.deepEqual(await send({ ...op, source: follow.source }), rejected);
    assert.deepEqual(await send({ ...target, session, action: "stop", turn: "stale" }), rejected);
    const rival = { ...op, correction: "100000000000000010" };
    const results = await Promise.all([send(op), send(rival)]);
    assert.deepEqual(results.map((item) => item.kind).sort(), ["amended", "rejected"]);
    const winner = results[0]?.kind === "amended" ? op : rival;
    await live.result();
    const final = await answer(current, "I limited it to last year.");
    assert.equal(final.changes, 1);
    assert(final.revision > running.progress.revision);
    assert.equal(final.milestones.length, 1);
    assert.deepEqual(await send(winner), { kind: "amended", revision: 1 });
    assert.deepEqual(await send({ ...winner, text: "Changed." }), rejected);
    assert.deepEqual(
      await send({ ...op, revision: 1, correction: "100000000000000011" }),
      rejected,
    );
    const fresh = { ...target, source: "100000000000000012" };
    await send({ ...fresh, action: "start", text: "New request." });
    await chat.nextTurn();
    await answer({ ...fresh, action: "read", session }, "Fresh context.");
    await cancel(t);
  },
});
