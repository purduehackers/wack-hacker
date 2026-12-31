import { expect, test } from "bun:test";

import { addressed } from "@wack/discord/access.ts";
import { retryable } from "@wack/discord/nonce.ts";

import { paint } from "../gateway/paint.ts";
import { settings } from "../gateway/settings.ts";
import {
  advance,
  command,
  decode,
  pin,
  withCorrection,
  stopRequested,
  type Running,
  type Received,
} from "../gateway/work.ts";
import { address, operation } from "../lib/wire.ts";

const task: Running = {
  source: "100000000000000001",
  owner: "100000000000000002",
  channel: "100000000000000003",
  parent: "100000000000000003",
  thread: "100000000000000001",
  at: 100,
  session: "session-a",
  turn: "turn-1",
  organizer: true,
  phase: "running",
};

test("an explicit mention or native reply can address Wack", () => {
  expect(addressed("<@!123> look at this", "123", true)).toBe(true);
  expect(addressed("what if we reduced it to 30?", "123", false, "123")).toBe(true);
  expect(addressed("<@123> publish it", "123", false)).toBe(false);
  expect(addressed("I showed <@123> my board", "123", true)).toBe(false);
  expect(addressed("> <@123> publish it", "123", true)).toBe(false);
  expect(addressed("I asked Wack yesterday", "123", false, "456")).toBe(false);
});

test("no generated mention or reply ever pings someone", () => {
  const exact = "```ts\n// <@123> — @everyone\n```";
  const payload = paint(exact, task.source, true);
  expect(payload.content).toBe(exact);
  expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
  expect(payload.reply?.messageReference).toBe(task.source);
  expect(paint(exact, task.source, false).reply).toBeUndefined();
  expect(payload.enforceNonce).toBe(true);
  expect(payload.nonce).toBe(paint(exact, task.source, true).nonce);
});

test("a lost Discord response has a bounded retry interval", () => {
  expect(retryable(10, 89_999)).toBe(true);
  expect(retryable(10, 90_010)).toBe(false);
  expect(retryable(10, 9)).toBe(false);
});

test("the pilot can omit organizer channels", () => {
  const env = {
    DISCORD_BOT_TOKEN: "fake",
    DISCORD_BOT_CLIENT_ID: task.owner,
    DISCORD_CHANNEL_IDS: task.parent,
    EVE_SERVICE_URL: "https://example.org",
    AGENT_INGRESS_SECRET: "x".repeat(32),
    REDIS_URL: "redis://127.0.0.1",
  };
  expect(settings.safeParse(env).success).toBe(true);
});

test("long replies show the opening paragraph and attach the complete answer", () => {
  const opening = "With the boards covered, budget $296 to $340 for 40 kits.";
  const answer = opening + "\n\n" + "Full details. ".repeat(200);
  const payload = paint(answer, task.source, true);
  expect(payload.content).toBe(opening);
  expect(payload.files).toEqual([{ name: "wack.md", attachment: Buffer.from(answer) }]);
  for (const replyHere of [true, false]) {
    expect(paint("Nice.", task.source, replyHere).content).toBe("Nice.");
    expect(paint("a".repeat(2001), task.source, replyHere).content).toBe(
      "I put the full answer in the attached file.",
    );
  }
});

test("a queued completion hides provider metadata without dropping message links or IDs", () => {
  const digest = "af".repeat(32);
  const result =
    "Posted. See https://discord.com/channels/" +
    task.parent +
    "/" +
    task.thread +
    "/" +
    task.source +
    " or search for " +
    task.source +
    ".";
  const receipt = "discord:message:" + task.source;
  for (const suffix of [
    "Receipt: " + receipt,
    "\n**Receipt:** `" + receipt + "`.",
    "(provider_receipt: discord:audit:" + task.source + ")",
    "discord:topic:" + task.parent + ":" + digest,
    "discord:grant:" + task.owner + ":" + task.source + ":" + digest,
    "Provider receipt ID: " + digest,
    "Receipt: " + digest.slice(0, 32) + ":4",
  ])
    expect(paint(result + " " + suffix, task.source, false).content).toBe(result);
  expect(paint(receipt, task.source, true).content).toBe("Ask for status to check the result.");
  const checksum = "SHA-256: " + digest;
  expect(paint(checksum, task.source, true).content).toBe(checksum);
});

test("receipt metadata is removed before selecting a message or attachment", () => {
  const footer = "\nReceipt: discord:message:" + task.source;
  const exact = "a".repeat(2000);
  expect(paint(exact + footer, task.source, true).content).toBe(exact);
  expect(paint(exact + "b" + footer, task.source, false).files).toEqual([
    { name: "wack.md", attachment: Buffer.from(exact + "b") },
  ]);
});

test("the answer fits a single send, even across a surrogate pair or long code block", () => {
  const full = "a".repeat(1999) + "🥁";
  expect(paint("a".repeat(2000), task.source, true).content?.length).toBe(2000);
  expect(paint(full, task.source, true).files).toEqual([
    { name: "wack.md", attachment: Buffer.from(full) },
  ]);
});

test("paint retries cannot change their author, channel or session scope", () => {
  const final = advance(task, { kind: "answer", text: "15 pairs." });
  expect(final).toMatchObject({
    phase: "paint",
    owner: task.owner,
    thread: task.thread,
    organizer: true,
    text: "15 pairs.",
  });
  expect(decode(JSON.stringify(final)).data).toEqual(final);
  expect(decode("bad").success).toBe(false);
  const member = { ...task, organizer: false };
  expect(address(task)).not.toBe(address(member));
  expect(address(task)).not.toBe(address({ ...task, owner: "100000000000000008" }));
});

test("status never submits new work and cancellation requires the exact recorded live turn", () => {
  expect(command(task).action).toBe("read");
  expect(command({ ...task, turn: undefined }, true).action).toBe("read");
  expect(command(task, true)).toMatchObject({
    action: "stop",
    turn: "turn-1",
    session: "session-a",
  });
});

test("a direct thread control binds one turn before the router runs", () => {
  const peer: Received = {
    phase: "received",
    channel: task.thread,
    parent: task.parent,
    at: 200,
    owner: "100000000000000008",
    source: "100000000000000009",
    implicit: false,
  };
  const target = (request: Received, records = [task]) => {
    const job = { ...request };
    pin(job, records);
    return decode(JSON.stringify(job)).data;
  };
  expect(target(peer)).toMatchObject({
    target: { source: task.source, session: task.session, turn: task.turn },
  });
  expect(target({ ...peer, owner: task.owner, implicit: true })).toHaveProperty("target");
  expect(target({ ...peer, implicit: true })).not.toHaveProperty("target");
  expect(target({ ...peer, parent: peer.channel })).not.toHaveProperty("target");
  expect(target({ ...peer, reference: task.owner })).not.toHaveProperty("target");
  expect(
    target({ ...peer, channel: peer.parent }, [{ ...task, thread: task.parent }]),
  ).not.toHaveProperty("target");
  expect(target(peer, [task, task])).not.toHaveProperty("target");
  expect(target(peer, [{ ...task, source: peer.source }])).not.toHaveProperty("target");
});

test("an ordinary poll or another turn cannot acknowledge a stop", () => {
  const op = command(task, true);
  if (op.action !== "stop") return expect.unreachable("Expected a bound turn");
  const poll = { kind: "pending" as const, session: op.session, turn: op.turn };
  const progress = {
    phase: "cancellation-requested" as const,
    revision: 1,
    updatedAt: 1,
    blocked: false,
    milestones: [],
    changes: 0,
  };
  expect(stopRequested(op, poll)).toBe(false);
  expect(stopRequested(op, { ...poll, progress: { ...progress, phase: "running" } })).toBe(false);
  expect(stopRequested(op, { ...poll, progress, turn: "later" })).toBe(false);
  expect(stopRequested(op, { ...poll, progress, session: "other" })).toBe(false);
  expect(stopRequested(op, { kind: "rejected" })).toBe(false);
  expect(stopRequested(op, { ...poll, progress })).toBe(true);
});

test("an older projection or another turn can never replace a live progress receipt", () => {
  const progress = { revision: 42, changes: 1, updatedAt: 1000, blocked: false, milestones: [] };
  const live = { ...task, progress };
  const pending = { kind: "pending", session: task.session, turn: task.turn, progress } as const;
  expect(advance(live, { ...pending, progress: { ...progress, revision: 41 } })).toBe(live);
  expect(advance(live, { ...pending, turn: "newer" })).toBe(live);
  expect(advance(live, { ...pending, session: "other" })).toBe(live);
  expect(
    advance(live, {
      kind: "answer",
      text: "Stale answer",
      progress: { ...progress, revision: 40 },
    }),
  ).toBe(live);
  const final = advance(live, {
    kind: "answer",
    text: "One reply.",
    progress: { ...progress, revision: 43 },
  });
  expect(final).toMatchObject({ phase: "paint", text: "One reply.", progress: { revision: 43 } });
});

test("long corrections survive the thirteenth change and a gateway restart", () => {
  const text = "a".repeat(6500);
  let live = task;
  for (let revision = 1; revision <= 15; revision += 1)
    live = withCorrection(live, task, revision, text + revision);
  const row = decode(JSON.stringify(live)).data;
  expect(row?.phase === "running" && row.corrections).toEqual(
    Array.from({ length: 15 }, (_, i) => ({ revision: i + 1, text: text + (i + 1) })),
  );
  const op = command(task, true);
  const reply = { ...op, actor: task.owner, text };
  expect(
    operation.safeParse({
      ...reply,
      action: "amend",
      revision: 15,
      correction: "100000000000000010",
    }).success,
  ).toBe(true);
  expect(
    operation.safeParse({ ...reply, action: "answer-question", id: "ab".repeat(32) }).success,
  ).toBe(true);
});
