/** @fileoverview Scope replays to this Discord application and the running community bot. */
import type { Ledger } from "../coordination.ts";
import type { Deduplicator } from "./events.ts";

/** Five minutes covers gateway resumption and deployment overlap. */
export function createDeduplicator(ledger: Ledger): Deduplicator {
  return { claim: (key) => ledger.cas("community:event:" + key, undefined, "claimed", 300) };
}
