/** @fileoverview Authorization to send is separate from evidence of the outcome. */

import {
  mayDecide,
  type ActionRecord,
  type ActionRequest,
  type Recheck,
} from "../../lib/approvals.ts";
import type { decide } from "../../lib/policy.ts";

/** Translate Verdex's decision into Eve's tool approval vocabulary. */
export function toolApproval(decision: ReturnType<typeof decide>) {
  if (decision === "allow") return "not-applicable";
  if (
    decision === "ask_requester" ||
    decision === "ask_second_admin" ||
    decision === "ask_second_organizer"
  )
    return "user-approval";
  return "denied";
}

/** A stored decision suffices for cancellation. Only an approval requires the full proposal. */
export interface StoredReview {
  record: ActionRecord;
  check: Recheck;
}
export interface PendingProposal extends StoredReview {
  input: ActionRequest;
  text: string;
}

/** Eve cannot acknowledge a gateway-owned effect until the writer records an outcome. */
export function canResume(record: ActionRecord): boolean {
  if (!record.approverId || !mayDecide(record, record.approverId)) return false;
  if (record.status === "denied") return true;
  if (record.provider === "discord")
    return record.status === "confirmed"
      ? !!record.providerReceipt
      : !record.providerReceipt && (record.status === "failed" || record.status === "unknown");
  return record.status === "authorized";
}

/** A recorded receipt cannot grant continued access after a reviewer loses the role. */
export async function canResumeWithAccess(record: ActionRecord, check: Recheck) {
  return (
    !!record.approverId &&
    canResume(record) &&
    (await check(record.principalId)) &&
    (record.principalId === record.approverId || (await check(record.approverId)))
  );
}
