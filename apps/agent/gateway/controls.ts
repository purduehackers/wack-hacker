/** @fileoverview Interpret direct task controls and report only facts from committed events. */

import { discordAuth, hasCapability } from "../lib/access.ts";
import type { Progress } from "../lib/progress.ts";
import { audit, type Audited, type Subject } from "../lib/wire.ts";

export type Fact = "status" | "change" | "effect" | Audited["effect"];

interface Task {
  source: string;
  owner: string;
  thread: string;
  organizer: boolean;
  at: number;
  turn?: string | undefined;
  accepted?: number | undefined;
  progress?: Progress | undefined;
  done?: boolean | undefined;
  objective?: string | undefined;
}

type Viewer = "public" | "requester" | "organizer" | "internal";

/** Actor, audience and thread must all match the selected task before contacting Eve. */
export function auditCommand(
  speaker: Subject,
  task: Subject & { replyId?: string | undefined },
  fact: Fact,
  reference?: string,
) {
  const allowed =
    speaker.organizer &&
    task.organizer &&
    speaker.owner === task.owner &&
    speaker.parent === task.parent &&
    speaker.thread === task.thread &&
    speaker.thread !== speaker.parent &&
    (!reference || reference === task.source || reference === task.replyId) &&
    fact !== "status" &&
    fact !== "change" &&
    fact !== "effect" &&
    hasCapability(discordAuth(speaker), "organization.read");
  const { owner, parent, thread, organizer, source } = task;
  return audit.safeParse(
    allowed && {
      owner,
      parent,
      thread,
      organizer,
      source,
      action: "audit",
      actor: speaker.owner,
    },
  ).data;
}

const confirmation = {
  announce: "Discord confirmed that I posted the announcement.",
  topic: "Discord confirmed that I updated the channel topic.",
  revoke: "Discord confirmed that I removed the role.",
  grant: "Discord confirmed that I granted the role.",
};

function phase(task: Task) {
  const current = task.progress?.phase;
  if (current === "cancelled") return "I stopped working on it.";
  if (current === "failed") return "I couldn't finish the task.";
  if (current === "completed") return "I finished working on it.";
  if (current === "lost" || (task.done && current)) return "I couldn't verify the final result.";
  if (task.done) return "I've finished responding.";
  if (current === "cancellation-requested")
    return "I requested a stop. I'm waiting for confirmation.";
  if (current === "waiting-for-approval") return "I'm waiting for approval.";
  if (current === "waiting-for-input" || task.progress?.blocked) return "I'm waiting for input.";
  if (current === "queued" || (!task.turn && !current)) return "It's queued.";
  return "I was still working on it at my last check.";
}

/** A superseded plan cannot describe the current state after a pause or stop. */
function pendingLookup(progress: Progress) {
  if (progress.phase && progress.phase !== "running") return [];
  const latest = progress.milestones.at(-1);
  if (latest?.activity !== "cms" && latest?.activity !== "discord") return [];
  const source = latest.activity === "cms" ? "the website" : "Discord events";
  if (latest.state === "failed") return ["I couldn't check " + source + "."];
  if (latest.state === "planned") return ["I plan to check " + source + "."];
  if (latest.state === "started") return ["I started checking " + source + "."];
  if (latest.state === "attempted")
    return ["I tried to check " + source + ". I don't have a result yet."];
  return [];
}

/** Shared status can name public lookups. Other receipts never disclose inputs or results. */
function findings(progress: Progress, privileged: boolean) {
  const lines = [];
  const records = progress.milestones;
  const checked = (activity: Progress["milestones"][number]["activity"], lookup = false) =>
    records.some(
      (item) =>
        item.activity === activity && item.state === "confirmed" && !!item.lookup === lookup,
    );
  const sources = [];
  if (checked("cms")) sources.push("the website");
  if (checked("discord")) sources.push("Discord events");
  if (sources.length) lines.push("I checked " + sources.join(" and ") + ".");
  if (privileged) {
    if (checked("history")) lines.push("I checked the channel history.");
    if (checked("memory", true)) lines.push("I checked the memory review queue.");
    if (checked("memory")) lines.push("I proposed a memory for review.");
    if (checked("action")) lines.push("I have a receipt for an approved action.");
  }
  lines.push(...pendingLookup(progress));

  return lines;
}

/** Eve can accept a new amendment before the next progress poll reflects it. */
function changeStatus(projection: Progress, accepted = 0) {
  if (accepted > projection.changes) return "I received your change.";
  if (projection.changeState === "applied") return "I used your latest change.";
  if (projection.changeState === "no-remaining-step")
    return "The task ended before I could use your latest change.";
  return "I received your change.";
}

/** Shared Discord replies must omit private objectives, raw outputs, identifiers and diagnostics. */
export function status(task: Task, viewer: Viewer, fact: Fact, receipt?: Audited): string {
  if (
    viewer === "requester" &&
    task.organizer &&
    receipt?.source === task.source &&
    receipt.effect === fact
  )
    return confirmation[receipt.effect];
  const projection = task.progress;
  const change =
    viewer === "requester" && projection && (projection.changes || task.accepted)
      ? changeStatus(projection, task.accepted)
      : undefined;
  if (fact === "change") return change ?? "I can't verify that change.";
  if (fact !== "status") return "I can't confirm that happened.";
  const lines = [phase(task)];
  if (projection) {
    lines.push(
      ...findings(projection, viewer === "internal" || (task.organizer && viewer === "organizer")),
    );
    if (change) lines.push(change);
    if (viewer === "internal") lines.push("Revision " + projection.revision + ".");
  }
  const updated = Math.floor(Math.max(projection?.updatedAt ?? 0, task.at) / 1000);
  lines.push("Last update <t:" + updated + ":R>.");
  return lines.join(" ");
}
