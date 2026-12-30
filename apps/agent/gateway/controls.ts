/** @fileoverview Interpret direct task controls and report only facts from committed events. */

import { discordAuth, hasCapability } from "../lib/access.ts";
import type { Progress } from "../lib/progress.ts";
import { audit, type Audited, type Subject } from "../lib/wire.ts";

const stop =
  /^(?:wait[,!]? |actually,? )?(?:(?:can|could|would) you )?(?:please )?(?:(?:stop|cancel|abort|pause)(?: (?:this|that|it|working|(?:this|that|the|my) (?:task|request)))?|(?:do not|don['’]t|stop|hold off on) (?:send|post|publish|email|submit|deploy|ship|run|continue|writing|working|sending|publishing|posting)(?: (?:it|this|that|anything|the (?:email|post|draft|message)))?)(?: (?:yet|now|please))?$/iu;

/** Only cancellation needs to bypass the conversational router. */
export function control(input: string) {
  return stop.test(input.trim().replace(/[.!? ]+$/u, "")) ? "stop" : "other";
}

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

/** "Did you post it?" can bind to one action. A named audience, count or compound request cannot. */
function requestedEffect(question: string) {
  const text = question
    .trim()
    .replace(/[.!? ]+$/u, "")
    .replace(/^(?:actually|please|status and),? /iu, "");
  if (
    /^(?:(?:did you (?:post|publish|send)|have you (?:posted|published|sent)) (?:it|that|the (?:announcement|post|message))|(?:was (?:it|the announcement)|has (?:it|the announcement) been) (?:posted|published|sent)|did (?:it|the announcement) go out)(?: yet)?$/iu.test(
      text,
    )
  )
    return "announce";
  if (
    /^(?:did you (?:change|update)|have you (?:changed|updated)) the (?:channel )?topic$/iu.test(
      text,
    )
  )
    return "topic";
  if (
    /^(?:(?:did you (?:grant|assign)|have you (?:granted|assigned)) the role|was the role (?:assigned|granted))$/iu.test(
      text,
    )
  )
    return "grant";
  if (/^(?:did you (?:revoke|remove)|have you (?:removed|revoked)) the role$/iu.test(text))
    return "revoke";
  return "unknown";
}

/** Actor, audience and thread must all match the selected task before contacting Eve. */
export function auditCommand(
  speaker: Subject,
  task: Subject & { replyId?: string | undefined },
  question: string,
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
    requestedEffect(question) !== "unknown" &&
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

const receiptQuery =
  /^(?:did|has|have|was|were|is|are) .{0,72}\b(?:send|sent|post|posted|publish|published|receive|received|go through|go out|gone out|assign|assigned|change|changed|updated|created|deleted|approve|approved|save|saved|reviewed|get (?:the )?roles?)\b/iu;
const changeQuery =
  /^(?:did you (?:get|see|receive|apply|use|include|record) my (?:latest )?(?:change|correction)|was my (?:latest )?(?:change|correction) (?:applied|received|recorded))$/iu;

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
    if (checked("workspace") || checked("native"))
      lines.push("I finished a step in the workspace.");
    if (checked("history")) lines.push("I checked the channel history.");
    if (checked("memory", true)) lines.push("I checked the memory review queue.");
    if (checked("memory")) lines.push("I proposed a memory for review.");
    if (checked("action")) lines.push("I have a receipt for an approved action.");
  }
  lines.push(...pendingLookup(progress));
  if (records.some((item) => item.state === "failed")) lines.push("At least one step failed.");
  if (records.some((item) => item.state === "unknown"))
    lines.push("I can't verify one result. Check it before trying again.");
  return lines;
}

/** Eve can accept a new amendment before the next progress poll reflects it. */
function changeStatus(projection: Progress, accepted = 0) {
  if (accepted > projection.changes) return "I received your change.";
  if (projection.changeState === "applied") return "A later step included your latest change.";
  if (projection.changeState === "no-remaining-step")
    return "The task ended before I could confirm a step with your latest change.";
  return "I received your change.";
}

/** Shared Discord replies must omit private objectives, raw outputs, identifiers and diagnostics. */
export function status(task: Task, viewer: Viewer, question: string, receipt?: Audited): string {
  if (
    viewer === "requester" &&
    task.organizer &&
    receipt?.source === task.source &&
    receipt.effect === requestedEffect(question)
  )
    return confirmation[receipt.effect];
  if (/\b(?:email|mail|sent|send)\b/iu.test(question)) return "I can't confirm it was sent.";
  const projection = task.progress;
  const change =
    viewer === "requester" && projection && (projection.changes || task.accepted)
      ? changeStatus(projection, task.accepted)
      : undefined;
  const request = question.trim().replace(/^(?:actually|please|status and),? /iu, "");
  if (changeQuery.test(request.replace(/[.!? ]+$/u, "")))
    return change ?? "I can't verify that change.";
  if (
    receiptQuery.test(request) ||
    requestedEffect(request) !== "unknown" ||
    /\b(?:roles?|publishing|published|posted)\b/iu.test(question)
  )
    return "I can't confirm that happened.";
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
