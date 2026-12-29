/** @fileoverview Exercise Discord admission, reply recovery and isolation without contacting Discord. */
import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";

import { Result } from "better-result";
import { defineEval, type EveEvalContext } from "eve/evals";
import { z } from "zod";

import { ActionStore, actionStore, staleDiscordClaimMs } from "../agent/lib/actions.ts";
import { effectCheck } from "../agent/lib/effect-interaction.ts";
import { capture } from "../agent/lib/memory/capture.ts";
import { restSourceCheck } from "../agent/lib/memory/discord.ts";
import { recall } from "../agent/lib/memory/recall.ts";
import { reviewQueue } from "../agent/lib/memory/store.ts";
import { approver, effects, member, privateRoom } from "../scripts/tools/effects.ts";
import { guildId } from "../shared/access.ts";
import { deliveryFiles } from "../shared/artifacts.ts";
import { database } from "../shared/database.ts";
import { type Effect, effectRequest } from "../shared/effects.ts";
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
  return { send, candidate, receipt, session, subject, reviewer };
}

/** Only the requester's button may resume the paused turn and execute the call. */
function reviewButton(
  t: EveEvalContext,
  proposal: Awaited<ReturnType<typeof propose>>,
  declineId: string,
) {
  const { send, candidate, receipt, session, subject, reviewer } = proposal;
  return async function respond(
    source: string,
    choice: "approve" | "deny" | "stop" | "revoke",
    stale?: string,
    change?: { decision: "dispute" | "resolve" | "revoke"; revision: number },
  ) {
    const suffix = change ? " " + change.decision + " " + change.revision : "";
    const text = "Review " + (choice === "deny" ? declineId : candidate.id) + suffix;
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
    if (change) assert(task.approval.text.toLowerCase().startsWith(change.decision));
    const answer = {
      ...read,
      action: "respond",
      turn: task.turn,
      id: task.approval.id,
      decision: choice === "deny" ? "deny" : "approve",
      actor: reviewer.owner,
    } as const;
    const rejected = { kind: "rejected" };
    assert.deepEqual(
      await send({
        ...read,
        action: "answer-question",
        turn: task.turn,
        actor: reviewer.owner,
        id: task.approval.id,
        text: "yes",
      }),
      rejected,
    );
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
    if (change?.decision === "revoke") assert(!final.text.includes(decision));
    else assert.equal(final.text, "Review finished.");
    return answer.id;
  };
}

/** Exercise every user-visible review transition against the same durable memory. */
async function review(t: EveEvalContext, reviewer: Subject) {
  const proposal = await propose(t, reviewer);
  const { send, candidate, receipt, session } = proposal;
  const alternative = await capture(
    { ...reviewer, source: secondSource(reviewer.organizer) },
    { channel: reviewer.thread, request: decision, outcome: "Candidate for rejection." },
  );
  assert(alternative);
  const respond = reviewButton(t, proposal, alternative.id);
  const lookup = () => recall(reviewer, "Hack Night", restSourceCheck(reviewer));
  assert.deepEqual(await lookup(), []);
  const stopped = await respond("100000000000000020", "stop");
  const revoked = await respond("100000000000000021", "revoke", stopped);
  const denied = await respond("100000000000000022", "deny", revoked);
  session.event("call.started", { count: 2 });
  assert.deepEqual(await reviewQueue(reviewer), [candidate]);
  assert.deepEqual(await lookup(), []);
  const approved = await respond("100000000000000023", "approve", denied);
  session.event("call.started", { count: 3 });
  assert.deepEqual(await reviewQueue(reviewer), []);
  assert.deepEqual(await lookup(), [{ ...candidate, revision: candidate.revision + 1 }]);
  const disputed = await respond("100000000000000026", "approve", approved, {
    decision: "dispute",
    revision: candidate.revision + 1,
  });
  assert.deepEqual(await lookup(), []);
  const restored = await respond("100000000000000027", "approve", disputed, {
    decision: "resolve",
    revision: candidate.revision + 2,
  });
  const verified = await lookup();
  assert.deepEqual(verified, [{ ...candidate, revision: candidate.revision + 3 }]);
  const memory = verified.map(({ id, revision }) => ({ id, revision }));
  const follow = { ...reviewer, source: "100000000000000024" };
  await send({ ...follow, action: "start", text: "Where is Hack Night?", memory });
  await session.nextTurn();
  const answer = await send({ ...follow, action: "read", session: receipt.session });
  assert(answer.kind === "answer" && answer.text === "In the atrium.");
  assert.deepEqual(answer.memory, memory);
  await respond("100000000000000028", "approve", restored, {
    decision: "revoke",
    revision: candidate.revision + 3,
  });
  assert.deepEqual(await lookup(), []);
  session.maxToolCalls(9);
  // Only the queue lookup, approval, dispute, resolution and revocation may complete.
  session.calledTool("review_memory", { count: 5 });
}

/** The provider may lose an acknowledgement. A second worker must never issue another write. */
async function dispatch(
  scope: Subject,
  answer: Decision,
  input: Effect,
  inspect: () => Promise<void>,
) {
  const db = database();
  assert(db);
  // Simulate a writer disappearing after dispatch, without sleeping through an entire lease.
  const store = new ActionStore(
    db,
    () => Date.now() - (input.kind === "topic" ? staleDiscordClaimMs : 0),
  );
  const bound = await store.read(answer.id);
  assert(Result.isOk(bound));
  const record = bound.value;
  assert.equal(record.status, "authorized");
  assert.equal(record.principalId, scope.owner);
  assert.equal(record.approverId, answer.actor);
  assert.equal(record.turnId, answer.turn);
  assert.equal(record.sessionId, answer.session);
  assert.equal(record.destination, scope.parent);
  const request = effectRequest(scope, input, record);
  const check = effectCheck(scope, input);
  const receipt =
    input.kind === "grant"
      ? ["discord", "grant", input.memberId, input.roleId, answer.id].join(":")
      : "discord:message:100000000000000052";
  const output =
    input.kind === "topic"
      ? ({ status: "unknown" } as const)
      : ({ status: "confirmed", providerReceipt: receipt } as const);
  const writes: string[] = [];
  const provide = async (key: string) => {
    if (input.kind === "topic") {
      await inspect();
      const replacement = await actionStore()?.quarantineDiscord(key);
      assert(replacement && Result.isOk(replacement) && replacement.value.status === "unknown");
    }
    writes.push(key);
    return output;
  };
  const firstAttempt = await store.dispatch(request, check, provide);
  assert(Result.isOk(firstAttempt) && firstAttempt.value.status === output.status);
  const recovery = await actionStore()?.dispatch(request, check, provide);
  assert(recovery && Result.isOk(recovery));
  assert.deepEqual(recovery.value, firstAttempt.value);
  assert.deepEqual(writes, [answer.id]);
  return output;
}

/** Gateway recovery polls the original turn until a committed receipt can resume it. */
async function recoverEffect(t: EveEvalContext, scope: Subject, answer: Decision, input: Effect) {
  const send = gateway(t);
  const read = { ...scope, session: answer.session, action: "read" } as const;
  const authorized = await send(read);
  assert(
    authorized.kind === "pending" &&
      authorized.turn === answer.turn &&
      authorized.approval?.dispatch,
  );
  assert.equal(authorized.approval.id, answer.id);
  assert.deepEqual(authorized.approval.dispatch, input);
  const inspect = async () => {
    const replay = await send(read);
    assert(replay.kind === "pending" && replay.turn === answer.turn);
    assert.deepEqual(replay.approval, authorized.approval);
  };
  await inspect();
  return dispatch(scope, answer, authorized.approval.dispatch, inspect);
}

type Fixture = (typeof effects)[number];

/** A click must bind the actual post, schedule or role displayed to the reviewer. */
function preview(text: string, { tool, input }: Fixture) {
  if (tool === "reminder") {
    assert(text.includes(privateRoom) && text.endsWith(input.text));
    assert(text.includes(input.schedule.cron) && text.includes(input.schedule.timezone));
  } else if (input.kind === "grant")
    assert(text.includes(input.memberId) && text.includes(input.roleId));
  else if (input.kind === "announce") assert(text.endsWith(input.content));
  else assert(text.includes(input.previous) && text.includes(input.topic));
}

/** The requester stays the principal even when another organizer approves a grant. */
async function action(t: EveEvalContext, fixture: Fixture) {
  const { source, thread, input, outcome, tool } = fixture;
  const scope = { source, thread, owner: first.owner, organizer: true, parent: privateRoom };
  const send = gateway(t);
  const request = await send({ ...scope, action: "start", text: fixture.request });
  assert(request.kind === "pending");
  const session = t.target.attach(request.session);
  const paused = await session.nextTurn();
  paused.awaitingInput();
  paused.notEvent("call.started");
  const read = { ...scope, action: "read", session: request.session } as const;
  const waiting = await send(read);
  assert(waiting.kind === "pending" && waiting.turn && waiting.approval);
  assert.equal(waiting.progress?.phase, "waiting-for-approval");
  const { approval, turn } = waiting;
  const grant = tool === "organizer_action" && input.kind === "grant";
  assert.equal(approval.review, grant ? "second-party" : "requester");
  assert.equal(approval.capability, "organization.write");
  assert.equal(approval.dispatch, undefined);
  preview(approval.text, fixture);
  const answer: Decision = {
    ...read,
    turn,
    action: "respond",
    decision: outcome === "denied" ? "deny" : "approve",
    id: approval.id,
    actor: grant ? approver : scope.owner,
  };
  const rejected = { kind: "rejected" };
  for (const actor of [grant ? scope.owner : approver, member, other.owner])
    assert.deepEqual(await send({ ...answer, actor }), rejected);
  assert.deepEqual(
    await send({ ...scope, source: "100000000000000053", action: "start", text: "yes" }),
    rejected,
  );
  if (grant || tool === "reminder") await interrupt(t, answer);
  else assert.equal((await send(answer)).kind, "pending");
  const receipt =
    tool === "organizer_action" && outcome !== "denied"
      ? await recoverEffect(t, scope, answer, input)
      : undefined;
  if (tool === "reminder" || receipt) {
    const resumed = await send(read);
    assert(resumed.kind === "pending" && resumed.turn === turn && !resumed.approval);
  }
  await session.nextTurn();
  if (outcome === "denied") {
    session.notEvent("call.started");
    session.calledTool(tool, { status: "rejected", count: 1 });
  } else {
    const output = receipt ?? {
      status: "confirmed",
      providerReceipt: answer.id.slice(0, 32) + ":1",
    };
    session.calledTool(tool, { input, output, count: 1 });
  }
  const final = await send(read);
  assert(final.kind === "answer" && !final.progress?.blocked);
  const milestone = final.progress?.milestones[0];
  assert.equal(milestone?.activity, "action");
  assert.equal(milestone.state, outcome === "denied" ? "failed" : outcome);
  assert.deepEqual(await send(answer), rejected);
  const record = await actionStore()?.read(answer.id);
  assert(record && Result.isOk(record) && record.value.status === outcome);
  assert.equal(record.value.approverId, answer.actor);
  session.maxToolCalls(1);
}

/** A question resumes the exact paused turn. An ordinary message cannot stand in for an answer. */
async function question(t: EveEvalContext) {
  const scope = {
    ...first,
    parent: privateRoom,
    thread: "100000000000000081",
    source: "100000000000000082",
  };
  const send = gateway(t);
  const start = await send({ ...scope, action: "start", text: "Ask about paint." });
  assert(start.kind === "pending");
  const session = t.target.attach(start.session);
  const paused = await session.nextTurn();
  paused.awaitingInput();
  const read = { ...scope, action: "read", session: start.session } as const;
  const task = await send(read);
  assert(task.kind === "pending" && task.turn && task.question);
  assert.equal(task.progress?.phase, "waiting-for-input");
  assert(task.question.text.includes("Which color?"));
  const answer = {
    ...read,
    turn: task.turn,
    action: "answer-question",
    id: task.question.id,
    actor: scope.owner,
    text: "purple",
  } as const;
  const rejected = { kind: "rejected" };
  assert.deepEqual(await send({ ...answer, actor: other.owner }), rejected);
  assert.deepEqual(await send({ ...answer, id: "f".repeat(64) }), rejected);
  assert.deepEqual(await send({ ...answer, turn: "stale" }), rejected);
  assert.deepEqual(await send({ ...answer, source: other.source }), rejected);
  assert.deepEqual(
    await send({ ...scope, action: "start", source: other.source, text: "yes" }),
    rejected,
  );
  assert.deepEqual(await send(answer), {
    kind: "pending",
    session: start.session,
    turn: task.turn,
  });
  await session.nextTurn();
  const result = await send(read);
  assert(result.kind === "answer" && result.text.includes("purple"));
  assert.deepEqual(await send(answer), rejected);
  session.maxToolCalls(1);
}

/** Three attachments must survive a replay without exposing their bytes to Eve. */
async function chart(t: EveEvalContext) {
  const scope = {
    ...first,
    parent: privateRoom,
    thread: "100000000000000083",
    source: "100000000000000084",
  };
  const send = gateway(t);
  const start = await send({ ...scope, action: "start", text: "Chart the workbench inventory." });
  assert(start.kind === "pending");
  const session = t.target.attach(start.session);
  await session.nextTurn();
  const read = { ...scope, action: "read", session: start.session } as const;
  const result = await send(read);
  assert(result.kind === "answer" && result.artifacts);
  assert.equal(result.artifacts.session, start.session);
  assert.deepEqual(
    result.artifacts.files.map((file) => file.name),
    ["chart.png", "chart.svg", "chart.csv"],
  );
  const uploads = await deliveryFiles(scope, result.artifacts);
  assert(Result.isOk(uploads));
  assert.equal(uploads.value[0]?.attachment.subarray(1, 4).toString(), "PNG");
  assert(uploads.value[1]?.attachment.toString().includes("<svg"));
  assert(uploads.value[2]?.attachment.toString().includes("Irons"));
  assert.deepEqual(await send(read), result);
  session.maxToolCalls(1);
}

/** Each effect has one turn in addition to the reviews, two probes, chart and question. */
async function approvals(t: EveEvalContext) {
  await review(t, organizer);
  await review(t, project);
  for (const fixture of effects) await action(t, fixture);
  t.maxToolCalls(4 + 2 * 9 + effects.length);
}

/** The real MCP route may publish one reader and no agent control tools. */
async function calendar(t: EveEvalContext) {
  async function request(method: string, token: string, name?: string) {
    const params = name ? { name, arguments: { guild_id: guildId, with_user_count: false } } : {};
    const reply = await Result.tryPromise(() =>
      t.target.fetch("/eve/v1/calendar", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    assert(Result.isOk(reply));
    return reply.value;
  }
  async function call(name?: string) {
    const response = await request(name ? "tools/call" : "tools/list", "a".repeat(64), name);
    assert.equal(response.status, 200);
    const payload = await Result.tryPromise(() => response.text());
    assert(Result.isOk(payload));
    const data = /^data: (.+)$/mu.exec(payload.value)?.[1];
    assert(data);
    const parsed = Result.try((): unknown => JSON.parse(data));
    assert(Result.isOk(parsed));
    return parsed.value;
  }
  assert.equal((await request("tools/list", "wrong")).status, 401);
  const tool = z.object({ name: z.literal("list_events") });
  assert(
    z.object({ result: z.object({ tools: z.tuple([tool]) }) }).safeParse(await call()).success,
  );
  assert(
    z.object({ error: z.object({ code: z.literal(-32_602) }) }).safeParse(await call("bash"))
      .success,
  );
  const event = z.object({
    name: z.literal("Hack Night 7.13"),
    user_count: z.never().optional(),
    description: z.never().optional(),
  });
  const output = z.object({
    result: z.object({ structuredContent: z.object({ events: z.tuple([event]) }) }),
  });
  assert(output.safeParse(await call("list_events")).success);
}

export default defineEval({
  async test(t) {
    await calendar(t);
    const denied = await Result.tryPromise(() =>
      t.target.fetch("/discord", { method: "POST", headers: { authorization: "Bearer invalid" } }),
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
    await chart(t);
    await question(t);
    await approvals(t);
  },
});
