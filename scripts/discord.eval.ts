/** @fileoverview Exercise Discord admission, reply recovery and isolation without contacting Discord. */
import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";

import { Result } from "better-result";
import { defineEval, type EveEvalContext } from "eve/evals";
import type { z } from "zod";

import { actionStore } from "../agent/lib/actions.ts";
import { capture } from "../agent/lib/memory/capture.ts";
import { restSourceCheck } from "../agent/lib/memory/discord.ts";
import { recall } from "../agent/lib/memory/recall.ts";
import { reviewQueue } from "../agent/lib/memory/store.ts";
import { type Decision, type operation, response, type Subject } from "../shared/wire.ts";
import { decision, project, reviewer as organizer, secondSource } from "./tools/review.ts";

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

function post(t: EveEvalContext, body: z.output<typeof operation>) {
  return Result.tryPromise(() =>
    t.target.fetch("/discord", {
      method: "POST",
      headers: {
        authorization: "Bearer " + process.env.AGENT_INGRESS_SECRET,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

function gateway(t: EveEvalContext) {
  return async function send(body: z.output<typeof operation>) {
    const res = await post(t, body);
    assert(Result.isOk(res));
    assert.equal(res.value.status, 200);
    const result = await Result.tryPromise(async () => response.safeParse(await res.value.json()));
    assert(Result.isOk(result));
    const data = result.value;
    assert(data.success);
    return data.data;
  };
}

/** Check the stored decision independently of the worker that accepted the click. */
async function interrupt(t: EveEvalContext, answer: Decision) {
  const result = await post(t, answer);
  assert(Result.isOk(result) && result.value.status === 503);
  const receipt = await actionStore()?.read(answer.id);
  const expected = answer.decision === "approve" ? "authorized" : "denied";
  assert(receipt && Result.isOk(receipt) && receipt.value.status === expected);
}

/** The requester's role can change between seeing a card and clicking it. */
async function revoke(t: EveEvalContext, answer: Decision) {
  const marker = process.env.EVAL_REVOKED_MARKER;
  assert(marker);
  assert(Result.isOk(await Result.tryPromise(() => writeFile(marker, "revoked", { flag: "wx" }))));
  assert.deepEqual(await gateway(t)(answer), { kind: "rejected" });
  assert(Result.isOk(await Result.tryPromise(() => unlink(marker))));
  const record = await actionStore()?.read(answer.id);
  assert(record && Result.isOk(record) && record.value.status === "invalidated");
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

/** Listing a candidate exposes its reference without approving or disclosing its text. */
async function propose(t: EveEvalContext, reviewer: Subject) {
  const send = gateway(t);
  const receipt = await send({ ...reviewer, action: "start", text: decision });
  assert(receipt.kind === "pending");
  const session = t.target.attach(receipt.session);
  await session.nextTurn();
  const subject = { ...reviewer, action: "read", session: receipt.session } as const;
  const captured = await send(subject);
  assert(captured.kind === "answer" && captured.text === "Noted.");
  session.calledTool("remember", { count: 1 });
  assert.equal(captured.progress?.milestones[0]?.state, "confirmed");
  const [candidate] = await reviewQueue(reviewer);
  assert(candidate && candidate.content === decision);
  const list = { ...reviewer, source: "100000000000000018" };
  await send({ ...list, action: "start", text: "Show pending reviews" });
  const listed = await session.nextTurn();
  listed.calledTool("review_memory", { count: 1, input: {} });
  listed.notEvent("interaction.opened");
  const listing = await send({ ...list, action: "read", session: receipt.session });
  assert(
    listing.kind === "answer" &&
      listing.text.includes(candidate.id) &&
      !listing.text.includes(decision),
  );
  const activity = listing.progress?.milestones[0];
  assert(activity?.activity === "memory" && activity.lookup && activity.state === "confirmed");
  return { send, candidate, receipt, session, subject };
}

/** Only the requester's button may resume the paused turn and execute the call. */
async function review(t: EveEvalContext, reviewer: Subject) {
  const { send, candidate, receipt, session, subject } = await propose(t, reviewer);
  const alternative = await capture(
    { ...reviewer, source: secondSource(reviewer.organizer) },
    { channel: reviewer.thread, request: decision, outcome: "Candidate for rejection." },
  );
  assert(alternative);
  const declineId = alternative.id;
  async function respond(
    source: string,
    choice: "approve" | "deny" | "stop" | "revoke",
    stale?: string,
  ) {
    const text = "Review " + (choice === "deny" ? declineId : candidate.id);
    const start = { ...reviewer, source, action: "start", text } as const;
    assert.deepEqual(await send(start), receipt);
    const paused = await session.nextTurn();
    paused.awaitingInput();
    paused.notEvent("call.started");
    const read = { ...subject, source };
    const task = await send(read);
    assert(task.kind === "pending" && task.turn && task.approval && task.progress?.blocked);
    assert.equal(task.progress.phase, "waiting-for-approval");
    assert.equal(task.approval.review, "requester");
    assert(task.approval.text.includes(decision));
    const answer = {
      ...read,
      action: "respond",
      turn: task.turn,
      id: task.approval.id,
      decision: choice === "deny" ? "deny" : "approve",
      actor: reviewer.owner,
    } as const;
    const rejected = { kind: "rejected" };
    assert.deepEqual(await send({ ...answer, actor: other.owner, decision: "approve" }), rejected);
    assert.deepEqual(await send({ ...answer, actor: other.owner, decision: "deny" }), rejected);
    assert.deepEqual(await send({ ...answer, id: stale ?? "f".repeat(64) }), rejected);
    assert.deepEqual(await send({ ...answer, turn: "stale" }), rejected);
    assert.deepEqual(await send({ ...answer, source: reviewer.source }), rejected);
    for (const typed of ["yes", "approve", "1"])
      assert.deepEqual(
        await send({ ...start, source: "100000000000000099", text: typed }),
        rejected,
      );
    const waiting = await send(read);
    assert(waiting.kind === "pending" && waiting.turn === task.turn);
    assert.deepEqual(waiting.approval, task.approval);
    if (choice === "revoke") {
      await revoke(t, answer);
      await send(read);
    } else if (choice === "stop") {
      const cancelled = await send({ ...read, action: "stop", turn: task.turn });
      assert(
        cancelled.kind === "pending" && cancelled.progress?.phase === "cancellation-requested",
      );
    } else {
      await interrupt(t, answer);
      const resumed = await send(read);
      assert(resumed.kind === "pending" && resumed.turn === task.turn && !resumed.approval);
    }
    await session.nextTurn();
    const final = await send(read);
    assert(final.kind === "answer" && !final.progress?.blocked);
    assert.deepEqual(await send(answer), rejected);
    if (choice === "stop" || choice === "revoke") {
      assert.equal(final.progress?.phase, "cancelled");
      return answer.id;
    }
    assert.equal(
      final.progress?.milestones[0]?.state,
      choice === "approve" ? "confirmed" : "failed",
    );
    assert.equal(final.text, "Review finished.");
    return answer.id;
  }
  const lookup = () => recall(reviewer, "Hack Night", restSourceCheck(reviewer));
  assert.deepEqual(await lookup(), []);
  const stopped = await respond("100000000000000020", "stop");
  const revoked = await respond("100000000000000021", "revoke", stopped);
  const denied = await respond("100000000000000022", "deny", revoked);
  session.event("call.started", { count: 2 });
  assert.deepEqual(await reviewQueue(reviewer), [candidate]);
  assert.deepEqual(await lookup(), []);
  await respond("100000000000000023", "approve", denied);
  session.event("call.started", { count: 3 });
  assert.deepEqual(await reviewQueue(reviewer), []);
  const verified = await lookup();
  assert.deepEqual(verified, [{ ...candidate, revision: candidate.revision + 1 }]);
  const memory = verified.map(({ id, revision }) => ({ id, revision }));
  const follow = { ...reviewer, source: "100000000000000024" };
  await send({ ...follow, action: "start", text: "Where is Hack Night?", memory });
  await session.nextTurn();
  const answer = await send({ ...follow, action: "read", session: receipt.session });
  assert(answer.kind === "answer" && answer.text === "In the atrium.");
  assert.deepEqual(answer.memory, memory);
  session.maxToolCalls(6);
  // Only the queue lookup and the approved call may complete.
  session.calledTool("review_memory", { count: 2 });
}

/** Keep the six-call budget in each independent review room, plus the two probes. */
async function reviews(t: EveEvalContext) {
  await review(t, organizer);
  await review(t, project);
  t.maxToolCalls(2 + 2 * 6);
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
    assert.equal(final.changeState, "applied");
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
    await reviews(t);
  },
});
