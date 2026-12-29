/** @fileoverview Expose bounded, committed activity without labels, tool arguments or results. */
import {
  calls,
  openInteractions,
  position,
  runs,
  type CallObservation,
  type SessionView,
  type TurnObservation,
} from "eve/events";
import { z } from "zod";

import type { Progress } from "../../shared/progress.ts";
import { commandResultSchema, writeResultSchema } from "./sandbox/operation.ts";
import type { changes } from "./updates.ts";

type Milestone = Progress["milestones"][number];
const commandReceipt = commandResultSchema.extend({ status: z.literal("completed") });
const failedRead = z.union([
  z.object({ isError: z.literal(true) }),
  z.object({ ok: z.literal(false) }),
  z.object({ error: z.union([z.string().min(1), z.object({ message: z.string().optional() })]) }),
]);

function kind(name: string): Milestone["activity"] {
  if (name === "cms__findEvents") return "cms";
  if (name === "discord__list_events") return "discord";
  if (name === "write_file" || name === "bash") return "workspace";
  return "tool";
}

/** A successful call to a future write tool does not establish a provider receipt. */
function outcome(call: CallObservation, activity: Milestone["activity"]): Milestone["state"] {
  if (call.state === "failed" || call.state === "rejected") return "failed";
  if (call.state === "requested" || call.state === "approval") return "planned";
  if (call.state === "running") return "started";
  if (call.state === "blocked") return "attempted";
  if (call.outcome !== "completed" || call.error) return "unknown";
  if (call.name === "write_file" && writeResultSchema.safeParse(call.output).success)
    return "confirmed";
  if (call.name === "bash") {
    const receipt = commandReceipt.safeParse(call.output);
    if (receipt.success) return receipt.data.exitCode === 0 ? "confirmed" : "failed";
  }
  if (activity === "cms" || activity === "discord") {
    if (failedRead.safeParse(call.output).success) return "failed";
    if (call.output) return "confirmed";
  }
  return "unknown";
}

/** Keep exact tool names inside Eve. The gateway only receives coarse activity categories. */
export function milestone(call: CallObservation): Milestone {
  const activity = kind(call.name);
  return {
    activity,
    state: outcome(call, activity),
    at: Date.parse(call.endedAt ?? call.startedAt ?? "") || 0,
  };
}

/** Use event order for revisions. Wall clocks only serve display. */
export function project(
  view: SessionView,
  task: TurnObservation,
  updates: ReturnType<typeof changes>,
): Progress {
  const { turnId } = task;
  const milestones = calls(view, { turnId, kind: "tool" })
    .filter((c) => !c.hidden && !c.name.startsWith("eve__"))
    .map(milestone)
    .sort((a, b) => a.at - b.at)
    .slice(-12);
  const latest = runs(view, { turnId }).at(-1);
  return {
    revision: position(view),
    updatedAt: Math.max(
      updates.at,
      milestones.at(-1)?.at ?? 0,
      Date.parse(task.endedAt ?? latest?.endedAt ?? latest?.startedAt ?? task.startedAt ?? "") || 0,
    ),
    changes: updates.entries.length,
    blocked: openInteractions(view).some((i) => i.turnId === turnId),
    milestones,
  };
}
