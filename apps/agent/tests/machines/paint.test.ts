/** @fileoverview Rehearse approval cards through revision changes, dropped claims and stale writes. */

import { expect, test } from "bun:test";

import { fixture } from "@wack/verification/redis.ts";
import { panic } from "better-result";
import { getSimplePaths } from "xstate/graph";

import { Ledger } from "../../gateway/ledger.ts";
import { paintRecord, pendingCard, repaint, type PaintRecord } from "../../gateway/paint.ts";
import { paint } from "./paint.ts";

const target = "af".repeat(32);
const messageId = "100000000000000001";

function apply(row: PaintRecord, event: string) {
  const claim = row.claim ?? "renderer-" + row.desiredRevision;
  const start = row.desiredRevision === 1 ? 1 : 20_000;
  if (event === "claim") return repaint(row, { type: "claim", claim, now: start });
  if (event === "ack") return repaint(row, { type: "ack", claim, messageId, now: start + 1 });
  if (event === "release" || event === "discard") return repaint(row, { type: event, claim });
  if (event === "close") return repaint(row, { type: "close" });
  if (event === "timeout") {
    const deadline = start + 90_000;
    const expired = repaint(row, { type: "claim", claim: "late", now: deadline });
    if (row.claim) expect(repaint(row, { type: "release", claim, now: deadline })).toEqual(expired);
    return expired;
  }
  return panic("Unexpected paint event " + event);
}

test("the Discord renderer matches each reachable review state", () => {
  const paths = getSimplePaths(paint);
  expect(paths).toHaveLength(17);
  for (const { steps } of paths) {
    let row = pendingCard(target);
    for (const { state, event } of steps) {
      if (event.type !== "xstate.init") row = apply(row, event.type);
      const { appliedRevision, desiredRevision } = state.context;
      expect(row).toMatchObject({
        targetId: target,
        phase: state.value,
        appliedRevision,
        desiredRevision,
        terminal: desiredRevision === 2,
      });
      expect(row.messageId).toBe(appliedRevision > 0 ? messageId : undefined);
      expect(paintRecord.safeParse(row).success).toBe(true);
      expect(repaint(row, { type: "ack", claim: "stale", messageId, now: 3 })).toBe(row);
      if (state.status === "done" || appliedRevision === 2)
        expect(repaint(row, { type: "claim", claim: "late", now: 90_001 })).toBe(row);
    }
  }
});

test.skipIf(!process.env.REDIS_TEST_URL)(
  "a delayed renderer cannot reopen the closed review in Redis",
  async () => {
    await using box = fixture();
    const ledger = new Ledger(box.redis, box.namespace);
    expect(await ledger.acquire()).toBe(true);
    const key = "review:" + target;
    let current = pendingCard(target);
    let prior: string | undefined;
    async function persist(next: PaintRecord) {
      const raw = JSON.stringify(next);
      expect(await ledger.cas(key, prior, raw, 60)).toBe(true);
      prior = raw;
      current = next;
    }
    await persist(apply(current, "claim"));
    const stale = JSON.stringify(current);
    const late = apply(current, "ack");
    const takeover = { type: "claim", claim: "successor", now: 15_000 } as const;
    expect(repaint(current, takeover)).toBe(current);
    await persist(repaint(current, { ...takeover, now: 15_001 }));
    expect(current.claim).toBe(takeover.claim);
    await persist(repaint(current, { type: "ack", claim: takeover.claim, now: 15_002, messageId }));
    const open = JSON.stringify(current);
    await persist(apply(current, "close"));
    await persist(apply(current, "claim"));
    await persist(apply(current, "ack"));
    expect(current).toMatchObject({ phase: "applied", terminal: true, appliedRevision: 2 });
    expect(await ledger.cas(key, stale, JSON.stringify(late), 60)).toBe(false);
    expect(await ledger.cas(key, open, JSON.stringify(late), 60)).toBe(false);
    expect(await ledger.read(key)).toBe(prior);
  },
);
