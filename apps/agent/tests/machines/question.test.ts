/** @fileoverview Replay Discord input races against Redis reservations and Eve's event projection. */

import { expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { fixture } from "@wack/verification/redis.ts";
import { panic, Result } from "better-result";
import { emptySessionView, type Fact, foldEvents } from "eve/events";
import type { Session } from "eve/sessions";

import { answerQuestion, pendingQuestion } from "../../agent/lib/question.ts";
import { Ledger } from "../../gateway/ledger.ts";
import { reserveQuestion, submitQuestion } from "../../gateway/question.ts";
import { advance, type Received, type Running } from "../../gateway/work.ts";
import * as access from "../../lib/access.ts";
import { type QuestionAnswer, wireNull } from "../../lib/wire.ts";
import { paths } from "../../verification/question.ts";

const source = "100000000000000001";
const parent = "100000000000000002";
const thread = "100000000000000003";
const owner = "100000000000000004";
const peer = "100000000000000005";
const reference = "100000000000000006";
const session = "session";
const turn = "turn";
const prompt = createHash("sha256")
  .update(JSON.stringify([session, turn, source, "prompt"]))
  .digest("hex");
const reply: Received = {
  phase: "received",
  owner,
  parent,
  at: 0,
  channel: thread,
  reference,
  source: "100000000000000007",
  answerTo: prompt,
  implicit: true,
};
const second = { ...reply, source: "100000000000000008" };
type Issue = ReturnType<typeof paths>[number][number]["state"]["issue"];

async function publish(ledger: Ledger) {
  const job: Running = {
    owner,
    source,
    parent,
    thread,
    session,
    turn,
    channel: parent,
    organizer: false,
    phase: "running",
    at: Date.now(),
  };
  const waiting = advance(job, {
    kind: "pending",
    session,
    turn,
    progress: {
      phase: "waiting-for-input",
      revision: 1,
      changes: 0,
      blocked: true,
      updatedAt: Date.now(),
      milestones: [],
    },
    question: { id: prompt, text: "Which color?", expiresAt: Date.now() + 60_000 },
  });
  expect(await ledger.acquire()).toBe(true);
  expect(await ledger.admit(source, JSON.stringify(waiting))).toBe(true);
  expect(await ledger.cas("question-message:" + reference, undefined, prompt, 60)).toBe(true);
}

function direct(issue: Issue) {
  if (issue === "speaker") return { ...reply, owner: peer };
  if (issue === "thread") return { ...reply, channel: peer };
  if (issue === "reference") return { ...reply, reference: peer };
  return reply;
}

/** Eve records when it opened the prompt, even across worker restarts. */
function history(issue: Issue) {
  const facts: Fact[] = [
    {
      type: "turn.started",
      data: {
        turnId: turn,
        cause: { deliveryId: source },
        metadata: { source },
        follows: wireNull,
      },
    },
    {
      type: "call.requested",
      data: {
        callId: "call",
        owner: { turnId: turn },
        capability: { kind: "tool", name: "ask_question" },
      },
    },
    {
      type: "interaction.opened",
      data: {
        interactionId: issue === "stale" ? "next" : "prompt",
        subject: { callId: "call" },
        request: {
          kind: issue === "approval" ? "approval" : "question",
          prompt: "Which color?",
          allowFreeform: true,
          options: [
            { id: "purple", label: "Purple" },
            { id: "green", label: "Green" },
          ],
        },
      },
    },
  ];
  const at = new Date(Date.now() - (issue === "expired" ? 600_000 : 0)).toISOString();
  return facts.map((item, line) => ({ ...item, meta: { at, position: { line, index: 0 } } }));
}

function receipt(deliveryId: string) {
  return {
    sessionId: session,
    deliveryId,
    stream: () => panic("Unexpected stream"),
    result: () => panic("Unexpected result"),
  };
}

test("expiry cancels only a still-open question and leaves a concurrent answer alone", async () => {
  const events = history("expired");
  const view = foldEvents(emptySessionView(), events);
  const cancellations: string[] = [];
  for (const settled of [true, false]) {
    const target: Pick<Session, "id" | "stream" | "cancel"> = {
      id: session,
      async *stream() {
        if (settled)
          yield {
            type: "interaction.settled",
            data: { interactionId: "prompt", outcome: "accepted" },
            meta: { at: new Date().toISOString(), position: { line: events.length, index: 0 } },
          };
      },
      async cancel(options) {
        cancellations.push(options?.turnId ?? "");
        return receipt("cancel");
      },
    };
    expect(await pendingQuestion(target, view, events, source)).toBe("closed");
    expect(cancellations).toEqual(settled ? [] : [turn]);
  }
});

function responder() {
  const keys = new Set<string>();
  const target: Pick<Session, "id" | "respond" | "cancel"> = {
    id: session,
    cancel: () => panic("Unexpected cancellation"),
    async respond(values, options) {
      const key = options.idempotencyKey;
      if (!key) return panic("Expected an idempotent Eve response");
      assert.deepEqual(values, [{ interactionId: "prompt", optionId: "purple" }]);
      expect(options.auth?.principalId).toBe(owner);
      keys.add(key);
      return receipt(key);
    },
  };
  return {
    keys,
    async submit(answer: QuestionAnswer, issue: Issue) {
      using cleanup = new DisposableStack();
      const audience = spyOn(access, "recheckAudience").mockResolvedValue(issue !== "revoked");
      cleanup.defer(() => audience.mockRestore());
      const events = history(issue);
      const view = foldEvents(emptySessionView(), events);
      const response = await answerQuestion(target, view, answer, events);
      return (await Result.tryPromise(async (): Promise<unknown> => response.json())).unwrap();
    },
  };
}

async function reserve(ledger: Ledger, issue: Issue, prior?: QuestionAnswer) {
  const op = await reserveQuestion(ledger, direct(issue), "1");
  if (op === "ignore" || op === "retry")
    return panic("Expected this requester to hold the question");
  if (prior) expect(op).toEqual(prior);
  return op;
}

const rehearse = test.skipIf(!process.env.REDIS_TEST_URL);
for (const [i, trace] of paths().entries()) {
  const title = trace.map(({ action }) => action ?? "open").join(" → ");
  rehearse("question " + i + " " + title, async () => {
    await using store = fixture();
    let ledger = new Ledger(store.redis, store.namespace);
    await publish(ledger);
    const eve = responder();
    let answer: QuestionAnswer | undefined;
    for (const { action, state } of trace) {
      if (action === "Ignore")
        expect(await reserveQuestion(ledger, direct(state.issue), "1")).toBe("ignore");
      if (action === "Reserve" || action === "Retry")
        answer = await reserve(ledger, state.issue, answer);
      if (action === "Compete") expect(await reserveQuestion(ledger, second, "2")).toBe("ignore");
      if (action === "LoseAck") {
        await ledger.release();
        ledger = new Ledger(store.redis, store.namespace);
        expect(await ledger.acquire()).toBe(true);
      }
      if (action === "Respond" || action === "Reject" || action === "Retry") {
        if (!answer) return panic("Missing reservation");
        const result = await eve.submit(answer, state.issue);
        expect(result).toEqual(
          action === "Reject" ? { kind: "rejected" } : { kind: "pending", session, turn },
        );
      }
      expect(eve.keys.size).toBe(state.writes);
      const held = await ledger.read("question-answer:" + prompt);
      expect(held).toBe(answer && reply.source);
    }
  });
}

rehearse("a rejected file lets the requester retry the original question", async () => {
  await using store = fixture();
  const ledger = new Ledger(store.redis, store.namespace);
  await publish(ledger);
  const inputs: unknown[] = [];
  using endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await Result.tryPromise(() => request.json());
      if (body.isOk()) inputs.push(body.value);
      return Response.json({ kind: "rejected", reason: "files" });
    },
  });
  const config = {
    DISCORD_BOT_TOKEN: "test",
    DISCORD_BOT_CLIENT_ID: peer,
    DISCORD_CHANNEL_IDS: [parent],
    REDIS_URL: "redis://127.0.0.1",
    EVE_SERVICE_URL: endpoint.url.href,
    AGENT_INGRESS_SECRET: crypto.randomUUID(),
  };
  const files = [
    { id: "100000000000000012", mediaType: "audio/ogg", size: 50, url: "https://example.org/file" },
  ];
  expect(await submitQuestion(ledger, config, reply, { text: "", files })).toBe("files");
  expect(inputs).toMatchObject([{ action: "answer-question", id: prompt, files }]);
  expect(await reserveQuestion(ledger, second, "x".repeat(3000))).toMatchObject({
    id: prompt,
    text: "x".repeat(3000),
  });
});
