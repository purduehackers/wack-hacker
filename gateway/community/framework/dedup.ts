/** @fileoverview Scope replays to this Discord application and its single leased gateway. */
import type { Ledger } from "../../ledger.ts";
import type { Deduplicator } from "./events.ts";

/** Five minutes covers gateway resumption and deployment overlap. */
export function createDeduplicator(ledger: Ledger): Deduplicator {
  return { claim: (key) => ledger.cas("community:event:" + key, undefined, "claimed", 300) };
}
