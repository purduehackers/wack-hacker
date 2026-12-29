/** @fileoverview A later policy can narrow a source but cannot broaden its original audience. */
import { disclosurePaths } from "../tests/machines/disclosure.ts";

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
  return disclosurePaths().map(({ start, steps }) => [start, ...steps]);
}
