/** @fileoverview A memory card binds the exact operation, revision and contents of one scoped record. */
import type { Client } from "@libsql/client";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

import { guildId } from "../../../shared/access.ts";
import { database } from "../../../shared/database.ts";
import { memoryRef, type MemoryHit, type SourceCheck } from "../../../shared/memory.ts";
import type { Subject } from "../../../shared/wire.ts";
import type { ActionRecord } from "../approvals.ts";
import { validProposalSources } from "./recall.ts";
import { reviewProposal, type ReviewState } from "./store.ts";

export const mutation = memoryRef.extend({
  decision: z.enum(["dispute", "resolve", "revoke"]).optional(),
});
export type Mutation = z.output<typeof mutation>;

export const reviewInput = mutation
  .partial()
  .extend({
    list: z.enum(["verified", "disputed"]).optional(),
  })
  .refine(
    (input) => {
      if (input.id || input.revision !== undefined || input.decision)
        return mutation.safeParse(input).success;
      return true;
    },
    {
      path: ["revision"],
      message: "Specify an ID and revision for a change. Omit both to list items.",
    },
  );

function requiredState(input: Mutation): ReviewState {
  if (input.decision === "dispute") return "verified";
  if (input.decision === "resolve") return "disputed";
  if (input.decision === "revoke") return "active";
  return "review";
}

class UnavailableMemory extends TaggedError("UnavailableMemory") {}

/** Recheck the same evidence when the card opens, on each click and before dispatch. */
export async function reviewTarget(
  scope: Subject,
  input: Mutation,
  check: SourceCheck,
  db?: Client,
) {
  const state = requiredState(input);
  const hit = await reviewProposal(scope, input, db, state);
  if (!hit) return Result.err(new UnavailableMemory());
  if (
    !input.decision &&
    hit.replaces &&
    !(await validProposalSources(scope, hit.replaces, check, db, "active"))
  )
    return Result.err(new UnavailableMemory());
  return (await validProposalSources(scope, input, check, db, state))
    ? Result.ok(hit)
    : Result.err(new UnavailableMemory());
}

/** Only the requester can approve a preference. Its contents must stay off the shared card. */
export function prompt(hit: MemoryHit, decision: Mutation["decision"]) {
  const body =
    hit.kind === "preference"
      ? "Your preference " + hit.id + ", revision " + hit.revision + "."
      : hit.content;
  const prior =
    hit.replaces && !decision
      ? "\nReplaces " + hit.replaces.id + " revision " + hit.replaces.revision + "."
      : "";
  const question = {
    approve:
      "Verify this " +
      hit.kind +
      (hit.organization
        ? " for organizers?"
        : hit.shared
          ? " for this project?"
          : " for this thread?"),
    dispute: "Dispute this " + hit.kind + " and pause its use?",
    resolve: "Resolve the dispute and restore this " + hit.kind + "?",
    revoke: "Revoke this " + hit.kind + " and remove its contents?",
  };
  const audience = hit.organization
    ? "\nDecisions and procedures can be recalled in organizer rooms with matching access."
    : hit.shared
      ? "\nThis applies across the parent channel and its public threads."
      : "";
  return question[decision ?? "approve"] + audience + prior + "\n\n" + body;
}

/** Existing verify cards retain their original fingerprint across releases. */
export function boundChange(hit: MemoryHit, decision: Mutation["decision"]) {
  return {
    id: hit.id,
    revision: hit.revision,
    text: prompt(hit, decision),
    ...(decision && { decision }),
    ...(hit.kind === "preference" && { content: hit.content }),
  };
}

/** A changed call cannot reuse a confirmed result after revocation removes the original text. */
export async function confirmedChange(
  scope: Subject,
  input: Mutation,
  record: ActionRecord,
  db = database(),
) {
  if (
    !db ||
    record.provider !== "memory" ||
    record.tool !== "review_memory" ||
    record.status !== "confirmed" ||
    record.providerReceipt !== record.id ||
    record.approverId !== scope.owner ||
    record.principalId !== scope.owner ||
    record.destination !== scope.thread ||
    record.revision !== input.revision
  )
    return false;
  const receipt = await Result.tryPromise(() =>
    db.execute({
      sql: `SELECT 1 FROM memory_reviews r JOIN memories m ON m.id=r.memory_id
      WHERE r.action_id=? AND r.memory_id=? AND r.revision=? AND r.decision=?
        AND r.reviewer_id=? AND m.guild_id=? AND m.parent_id=? AND m.organizer=?`,
      args: [
        record.id,
        input.id,
        input.revision,
        input.decision ?? "approve",
        scope.owner,
        guildId,
        scope.parent,
        Number(scope.organizer),
      ],
    }),
  );
  return Result.isOk(receipt) && receipt.value.rows.length === 1;
}
