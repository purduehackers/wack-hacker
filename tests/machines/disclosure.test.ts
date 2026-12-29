/** @fileoverview Compare the TLA traces with real review, consolidation and disclosure decisions. */
import { expect, test } from "bun:test";

import type { Client } from "@libsql/client";
import { panic } from "better-result";

import { capture } from "../../agent/lib/memory/capture.ts";
import { dream } from "../../agent/lib/memory/dream.ts";
import { recall, stillVisible } from "../../agent/lib/memory/recall.ts";
import { review, reviewProposal } from "../../agent/lib/memory/store.ts";
import type { MemoryRef, SourceCheck } from "../../shared/memory.ts";
import type { Subject } from "../../shared/wire.ts";
import { configure, fixture } from "../memory/fixture.ts";
import { disclosurePaths } from "./disclosure.ts";

const second = "810000000000000005";
const sibling = "810000000000000006";
const otherParent = "810000000000000007";
const peer = "810000000000000008";
const otherSource = "810000000000000009";
const secondThread = "810000000000000010";
const decision = "We decided to use a laser cutter for the badges.";
const preference = "Remember I prefer silver badges.";
type Scenario = ReturnType<typeof disclosurePaths>[number]["input"];

async function propose(db: Client, subject: Subject, request: string) {
  const candidate = await capture(
    subject,
    { request, outcome: "Submitted for review.", channel: subject.thread },
    db,
  );
  if (!candidate) return panic("No candidate");
  return candidate;
}

/** Merge evidence from two source threads before a third thread requests the decision. */
async function seed(db: Client, subject: Subject, input: Scenario): Promise<MemoryRef> {
  configure(subject.parent, false, input.scope !== "thread");
  const ref = await propose(db, subject, input.scope === "personal" ? preference : decision);
  if (!input.verified) return ref;
  if (input.scope === "parent") {
    const duplicate = await propose(
      db,
      { ...subject, source: second, owner: peer, thread: secondThread },
      decision,
    );
    const merged = await dream(
      async () => [{ kind: "merge", sourceIds: [duplicate.id], targetId: ref.id }],
      { daily: true, check: async () => true },
      db,
    );
    expect(merged).toBe(true);
    ref.revision++;
  }
  const proposal = await reviewProposal(subject, ref, db);
  if (!proposal) return panic("Expected a review proposal");
  expect(await review(subject, proposal, "approve", db)).toBe(true);
  return { id: ref.id, revision: proposal.revision + 1 };
}

for (const { input, steps } of disclosurePaths()) {
  const boundary = input.linked ? input.scope : "other parent";
  const name = input.verified ? boundary : "candidate";
  const events = steps.map(({ action }) => action).join(" → ");
  test("sibling lookup for " + name + " follows " + events, async () => {
    const { db, subject } = await fixture();
    const ref = await seed(db, subject, input);
    const destination = {
      ...subject,
      parent: input.linked ? subject.parent : otherParent,
      thread: sibling,
      owner: input.scope === "personal" ? subject.owner : peer,
      source: otherSource,
    };
    configure(destination.parent, false, true);
    const hidden = new Set<string>();
    const checked = new Set<string>();
    const check: SourceCheck = async (entry) => {
      checked.add(entry.source);
      return (
        entry.parent === subject.parent &&
        entry.channel === (entry.source === second ? secondThread : subject.thread) &&
        entry.owner === (entry.source === second ? peer : subject.owner) &&
        !hidden.has(entry.source)
      );
    };
    for (const { action, state } of steps) {
      switch (action) {
        case "Read": {
          const hits = await recall(destination, "badges", check, db);
          expect(hits.map(({ id, revision }) => ({ id, revision }))).toEqual(
            state.phase === "queued" ? [ref] : [],
          );
          if (state.phase === "queued") expect(checked).toEqual(new Set([subject.source, second]));
          break;
        }
        case "Narrow":
          configure(destination.parent);
          break;
        case "LoseRole":
          destination.organizer = false;
          break;
        case "LoseFirst":
        case "LoseSecond":
          hidden.add(action === "LoseFirst" ? subject.source : second);
          break;
        case "Dispute":
        case "Resolve": {
          const current = { ...ref, revision: ref.revision + state.revision - 1 };
          const change = action === "Dispute" ? "dispute" : "resolve";
          expect(await review(subject, current, change, db)).toBe(true);
          if (state.verified)
            expect(await recall(destination, "badges", check, db)).toMatchObject([
              { id: ref.id, revision: ref.revision + state.revision },
            ]);
          break;
        }
        case "Send":
          checked.clear();
          expect(await stillVisible(destination, [ref], check, db)).toBe(
            state.phase === "delivered",
          );
          if (hidden.size || state.phase === "delivered")
            expect(checked).toEqual(new Set([subject.source, second]));
          break;
      }
    }
  });
}
