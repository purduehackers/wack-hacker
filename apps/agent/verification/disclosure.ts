/** @fileoverview A later policy can narrow a source but cannot broaden its original audience. */

import assert from "node:assert/strict";

import { via } from "@wack/verification/check.ts";

import { guardHistory, historySources } from "../agent/lib/alexandria.ts";
import { wireNull } from "../lib/wire.ts";
import { disclosurePaths, sessionView } from "../tests/machines/disclosure.ts";
import { organizer } from "../tests/policy-fixture.ts";

export const coverage = [
  "delivered",
  "withheld",
  "withheld",
  "delivered",
  "rejected",
  "rejected",
  "rejected",
  "rejected",
  "withheld",
  "withheld",
  "withheld",
  "withheld",
  "withheld",
  "withheld",
  "queued",
  "rejected",
  "queued",
  "recovered",
  "continued",
];
export const requiredSteps = [
  "Read Send",
  "Read Narrow Send",
  "Read LoseRole Send",
  "Read LoseFirst Send",
  "Read LoseFirst Rebuild",
  "Read Elapse",
  "Read LoseSecond Send",
  "Read Dispute Send",
  "Read Dispute Resolve Send",
];

export const witnesses = {
  unbound: "Read",
  thread: "Read",
  personal: "Read",
  parent: "Read",
  review: "Read",
  policy: "Read Narrow Send",
  member: "Read LoseRole Send",
  first: "Read LoseFirst Send",
  "forget-dialogue": "Read Elapse",
  "carry-history": "Read Elapse",
  "stale-history": "Read LoseFirst Rebuild",
  second: "Read LoseSecond Send",
  revision: "Read Dispute Resolve Send",
};

const source = {
  channel: "100000000000000001",
  message: "100000000000000002",
  digest: "0".repeat(64),
};
/** Pin the actor, scope, grant changes and relative revision throughout each replay. */
export async function paths() {
  const history = [true, false, true].map((linked, i) => {
    const view = sessionView([{ source }], linked ? [source] : wireNull);
    const eligible =
      (i === 2
        ? historySources(sessionView([{ source }], wireNull), "turn-0", view)
        : historySources(view, "turn-0")
      )?.length === 1;
    const initial = { scope: "history", linked, verified: true };
    return [
      { state: { ...initial, phase: "requested" } },
      { action: "Read", state: { ...initial, phase: eligible ? "queued" : "rejected" } },
    ];
  });
  const view = sessionView(["raw"], [source]);
  const session = { id: "history", auth: { current: organizer, initiator: organizer } };
  const tools = {};
  let reset: string | undefined;
  const fresh = await guardHistory(
    {
      view,
      turnId: "turn-0",
      session,
      async reset(id) {
        reset = id;
      },
    },
    {
      tools,
      instructions: [],
      messages: [
        { role: "assistant", content: "revoked" },
        { role: "user", content: "Draw a butterfly" },
      ],
    },
    async () => undefined,
  );
  assert.equal(fresh.tools, tools);
  assert.deepEqual(fresh.messages, [{ role: "user", content: "Draw a butterfly" }]);
  const linked = !!historySources(sessionView(["raw"], [source], reset), "turn-0");
  const queued = { phase: "queued", scope: "history", linked: true, verified: true };
  const lost = { ...queued, first: false };
  const recovered = via(
    [{ ...queued, phase: "requested" }, queued, lost, { ...lost, phase: "recovered", linked }],
    "Read",
    "LoseFirst",
    "Rebuild",
  );
  return [
    ...disclosurePaths().map(({ start, steps }) => [start, ...steps]),
    ...history,
    recovered,
    await continuation(),
  ];
}

async function continuation() {
  const view = sessionView(["raw"], [source]);
  const session = { id: "history", auth: { current: organizer, initiator: organizer } };
  const tools = {};
  const queued = { phase: "queued", scope: "history", linked: true, verified: true };
  const dialogue = [
    { role: "user" as const, content: "Can you draw a dog?" },
    { role: "assistant" as const, content: "A beagle, or a poodle?" },
    { role: "user" as const, content: "The second one." },
  ];
  let reads = 0;
  const next = await guardHistory(
    { view, session, turnId: "later" },
    {
      tools,
      instructions: [],
      messages: [
        { role: "user", content: "Research the archive" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              callId: "call-0",
              toolName: "alexandria__alexandria",
              input: {},
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              callId: "call-0",
              toolName: "alexandria__alexandria",
              output: { type: "text", value: "old evidence" },
            },
          ],
        },
        { role: "assistant", content: "old evidence" },
        ...dialogue,
      ],
    },
    async () => {
      reads++;
      return undefined;
    },
  );
  assert.equal(reads, 0);
  assert.deepEqual(next.messages.slice(1), dialogue);
  return via(
    [
      { ...queued, phase: "requested" },
      queued,
      {
        ...queued,
        phase: next.messages.length === 4 ? "continued" : "forgotten",
        linked:
          !!historySources(view, "later") || JSON.stringify(next.messages).includes("old evidence"),
      },
    ],
    "Read",
    "Elapse",
  );
}
