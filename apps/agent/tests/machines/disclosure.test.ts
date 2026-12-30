/** @fileoverview Compare the TLA traces with real review, consolidation and disclosure decisions. */

import { expect, test } from "bun:test";

import type { Client } from "@libsql/client";
import { panic } from "better-result";

import type { MemoryRef, SourceCheck } from "../../lib/memory.ts";
import { capture } from "../../lib/memory/capture.ts";
import { dream } from "../../lib/memory/dream.ts";
import { recall, stillVisible } from "../../lib/memory/recall.ts";
import { review, reviewProposal, reviewQueue } from "../../lib/memory/store.ts";
import { channelPolicies } from "../../lib/policy.ts";
import type { Subject } from "../../lib/wire.ts";
import { configure, fixture, legacyProject } from "../memory/fixture.ts";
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
    {
      request,
      proposedKind: "decision",
      outcome: "Submitted for review.",
      channel: subject.thread,
    },
    db,
  );
  if (!candidate) return panic("No candidate");
  return candidate;
}

async function consolidate(db: Client, subject: Subject) {
  configure(subject.parent, false, true);
  const ids = [subject.parent, otherParent, sibling].join(",");
  process.env.DISCORD_CHANNEL_IDS = ids;
  process.env.ORGANIZER_CHANNEL_IDS = ids;
  const policy = channelPolicies.parse(process.env.WACK_CHANNEL_POLICY)[subject.parent];
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({
    [subject.parent]: policy,
    [otherParent]: policy,
    [sibling]: policy,
  });
  const first = await propose(db, subject, decision);
  const next = await propose(
    db,
    { ...subject, parent: otherParent, thread: otherParent, owner: peer, source: second },
    "We decided to bring all badge blanks on Friday.",
  );
  expect(
    await dream(
      async ({ candidates }) =>
        candidates.length === 2
          ? [
              {
                kind: "propose",
                sourceIds: [first.id, next.id],
                content: "Laser cut badges on Friday.",
              },
            ]
          : [],
      { daily: true, check: async () => true },
      db,
    ),
  ).toBe(true);
  const [pending] = await reviewQueue(subject, db);
  if (!pending) return panic("Missing cross-room proposal");
  expect(await recall(subject, "badges", async () => true, db)).toBeEmpty();
  expect(await review(subject, pending, "approve", db)).toBe(true);
  return { id: pending.id, revision: pending.revision + 1 };
}

/** Merge evidence from two source threads before a third thread requests the decision. */
async function seed(db: Client, subject: Subject, input: Scenario): Promise<MemoryRef> {
  configure(subject.parent, input.scope === "thread", input.scope !== "thread");
  const ref = await propose(db, subject, input.scope === "personal" ? preference : decision);
  if (input.scope === "thread") await legacyProject(db, subject.thread);
  if (!input.verified) return ref;
  if (input.scope === "parent") {
    const duplicate = await propose(
      db,
      { ...subject, source: second, owner: peer, thread: secondThread },
      decision,
    );
    await legacyProject(db, "parent:" + subject.parent);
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

function sourceMatches(entry: Parameters<SourceCheck>[0], subject: Subject, organization: boolean) {
  if (entry.source === second)
    return (
      entry.parent === (organization ? otherParent : subject.parent) &&
      entry.channel === (organization ? otherParent : secondThread) &&
      entry.owner === peer
    );
  return (
    entry.source === subject.source &&
    entry.parent === subject.parent &&
    entry.channel === subject.thread &&
    entry.owner === subject.owner
  );
}
async function setupLookup(input: Scenario) {
  const { db, subject } = await fixture();
  const organization = input.scope === "organization";
  if (organization) subject.thread = subject.parent;
  const ref = organization ? await consolidate(db, subject) : await seed(db, subject, input);
  const destination = {
    ...subject,
    parent: organization ? sibling : input.linked ? subject.parent : otherParent,
    thread: organization ? secondThread : sibling,
    owner: peer,
    source: otherSource,
  };
  if (!organization) configure(destination.parent, false, true);
  return { db, subject, organization, ref, destination };
}

for (const { input, steps } of disclosurePaths()) {
  const boundary = input.linked ? input.scope : "other parent";
  const name = input.verified ? boundary : "candidate";
  const events = steps.map(({ action }) => action).join(" → ");
  test("sibling lookup for " + name + " follows " + events, async () => {
    const { db, subject, organization, ref, destination } = await setupLookup(input);
    const hidden = new Set<string>();
    const checked = new Set<string>();
    const check: SourceCheck = async (entry) => {
      checked.add(entry.source);
      return sourceMatches(entry, subject, organization) && !hidden.has(entry.source);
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
