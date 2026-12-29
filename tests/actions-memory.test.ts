/** @fileoverview A committed review is a receipt even if the worker lost its acknowledgement. */
import { expect, mock, test } from "bun:test";
import { join } from "node:path";

import { panic, Result } from "better-result";

import { ActionStore, type ActionRequest } from "../agent/lib/actions.ts";
import { capture } from "../agent/lib/memory/capture.ts";
import { review, reviewProposal } from "../agent/lib/memory/store.ts";
import { fixture } from "./memory/fixture.ts";

test("an interrupted denial cannot close the action while leaving the proposal open", async () => {
  const { db, subject } = await fixture();
  await db.executeMultiple(
    await Bun.file(join(import.meta.dir, "../migrations/0004_operations.sql")).text(),
  );
  const text = "We decided to open early on Fridays.";
  const ref = await capture(
    subject,
    { channel: subject.thread, request: text, proposedKind: "decision", outcome: "Noted." },
    db,
  );
  if (!ref || !(await reviewProposal(subject, ref, db))) return panic("Missing proposal");
  const store = new ActionStore(db);
  const input: ActionRequest = {
    sessionId: "session",
    turnId: "turn",
    callId: "call",
    interactionId: "interaction",
    principalId: subject.owner,
    provider: "memory",
    tool: "review_memory",
    risk: "write",
    args: { ...ref, text },
    revision: ref.revision,
    destination: subject.thread,
    expiresAt: Date.now() + 60_000,
  };
  const allow = async (actor: string) => actor === subject.owner;
  const proposed = await store.propose(input, allow);
  if (Result.isError(proposed)) return panic("Missing action", proposed.error);
  await db.execute(
    "CREATE TRIGGER interrupt BEFORE INSERT ON memory_reviews BEGIN SELECT RAISE(ABORT,'stop'); END",
  );
  let reserved = false;
  expect(
    await review(subject, ref, "reject", db, {
      id: proposed.value.id,
      async reserve(tx) {
        const saved = await new ActionStore(tx).decide(input, subject.owner, false, allow);
        reserved = Result.isOk(saved) && saved.value.status === "denied";
        return reserved;
      },
    }),
  ).toBe(false);
  expect(reserved).toBe(true);
  expect(await store.read(input)).toMatchObject({ value: { status: "pending" } });
  expect(await reviewProposal(subject, ref, db)).toMatchObject(ref);
  expect((await db.execute("SELECT decision FROM memory_reviews")).rows).toEqual([]);
});

test.each([true, false])(
  "only the matching action can reconcile a committed review (%s)",
  async (sameCall) => {
    const { db, subject } = await fixture();
    await db.executeMultiple(
      await Bun.file(join(import.meta.dir, "../migrations/0004_operations.sql")).text(),
    );
    const source = "We decided to hold meetings on Fridays.";
    const ref = await capture(
      subject,
      { channel: subject.thread, request: source, proposedKind: "decision", outcome: "Noted." },
      db,
    );
    if (!ref || !(await reviewProposal(subject, ref, db))) return panic("Missing memory candidate");
    const store = new ActionStore(db);
    const request: ActionRequest = {
      sessionId: "session",
      turnId: "turn",
      callId: "call",
      interactionId: "interaction",
      principalId: subject.owner,
      provider: "memory",
      tool: "review_memory",
      risk: "write",
      args: { ...ref, text: source },
      revision: ref.revision,
      destination: subject.thread,
      expiresAt: Date.now() + 60_000,
    };
    const allow = async (actor: string) => actor === subject.owner;
    const proposed = await store.propose(request, allow);
    if (Result.isError(proposed)) return panic("Missing action", proposed.error);
    const approved = await store.decide(request, subject.owner, true, allow);
    expect(approved).toMatchObject({ value: { status: "authorized" } });
    let verified = false;
    const send = mock(async (id: string) => {
      verified = await review(subject, ref, "approve", db, sameCall ? id : "other");
      return { status: "unknown" } as const;
    });
    expect(await store.dispatch(request, allow, send)).toMatchObject({
      value: { status: "unknown" },
    });
    expect(verified).toBe(true);
    expect(await store.recover({ memory: true })).toMatchObject({ value: Number(sameCall) });
    expect(await store.recover({ memory: true })).toMatchObject({ value: 0 });
    const status = sameCall ? "confirmed" : "unknown";
    expect(await store.dispatch(request, allow, send)).toMatchObject({ value: { status } });
    expect(send).toHaveBeenCalledTimes(1);
  },
);
