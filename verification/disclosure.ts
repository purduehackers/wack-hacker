/** @fileoverview A later policy can narrow a source but cannot broaden its original audience. */
import { historySources } from "../agent/lib/alexandria.ts";
import { wireNull } from "../shared/wire.ts";
import { disclosurePaths, sessionView } from "../tests/machines/disclosure.ts";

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
];
export const requiredSteps = [
  "Read Send",
  "Read Narrow Send",
  "Read LoseRole Send",
  "Read LoseFirst Send",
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
  second: "Read LoseSecond Send",
  revision: "Read Dispute Resolve Send",
};

/** Pin the actor, scope, grant changes and relative revision throughout each replay. */
export function paths() {
  const source = {
    channel: "100000000000000001",
    message: "100000000000000002",
    digest: "0".repeat(64),
  };
  const history = [true, false, true].map((linked, i) => {
    const view = sessionView([{ source }], linked ? [source] : wireNull);
    const eligible =
      (i === 2 ? historySources(sessionView([{ source }], wireNull), view) : historySources(view))
        ?.length === 1;
    const initial = { scope: "history", linked, verified: true };
    return [
      { state: { ...initial, phase: "requested" } },
      { action: "Read", state: { ...initial, phase: eligible ? "queued" : "rejected" } },
    ];
  });
  return [...disclosurePaths().map(({ start, steps }) => [start, ...steps]), ...history];
}
