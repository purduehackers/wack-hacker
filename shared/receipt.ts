/** @fileoverview Eve retains the complete provider receipt for progress and recovery. */
import { settlement } from "../agent/lib/approvals.ts";

/** A model can report the outcome without seeing an internal identifier. */
export function receiptOutput(output: unknown) {
  const status = settlement.safeParse(output).data?.status ?? "unknown";
  return { type: "json", value: { status } } as const;
}
