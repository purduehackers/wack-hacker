/** @fileoverview Interpret direct task controls and report only facts from committed events. */
import type { Progress } from "../shared/progress.ts";

const stop =
  /^(?:wait[,!]? |actually,? )?(?:(?:can|could|would) you )?(?:please )?(?:(?:stop|cancel|abort|pause)(?: (?:this|that|it|working|(?:this|that|the|my) (?:task|request)))?|(?:do not|don['’]t|stop|hold off on) (?:send|post|publish|email|submit|deploy|ship|run|continue|writing|working|sending|publishing|posting)(?: (?:it|this|that|anything|the (?:email|post|draft|message)))?)(?: (?:yet|now|please))?$/iu;
const protectedReply =
  /^(?:(?:yes|yep|yeah|ok|okay|no)(?:[ ,]+(?:please|go ahead|do it|send it|publish it))?$|(?:approve|approved|confirm|do it|go ahead|send it|publish it|reset|retry|try again|connect|reconnect)\b)/iu;
const correction =
  /^(?:instead|i meant|only (?:use|look|search|check|include|cover|last)|change (?:it|the|that)|narrow|limit (?:it|that|the)|make (?:it|that)|switch to|use .+ instead|use last year|exclude|skip (?:the|that)|focus on|add .+ to (?:that|it|the plan)|(?:last|this) year only)\b/iu;
const mutation =
  /\b(?:send|post|publish|delete|buy|email|approve|deploy|transfer|charge|reset)\b/iu;
const progressQuery =
  /^(?:(?:any |what['’]s the )?(?:status|progress|news|updates?|results)(?:$| (?:yet|on|so far|please)\b)|how(?:'s|’s| is| are) (?:it|that|things|you|the .+) (?:going|coming|doing)|what (?:have you|did you) (?:find|found|learn|discover)|are (?:we|you) (?:done|finished|still working)|where are (?:we|you)|did you finish|have you (?:finished|found))\b/iu;
const receiptQuery =
  /^(?:did|has|have|was|were|is|are) .{0,72}\b(?:send|sent|post|posted|publish|published|receive|received|go through|go out|gone out|assign|assigned|change|changed|updated|created|deleted|get (?:the )?roles?)\b/iu;

/** Classification alone gives no authority. The gateway must bind the actor to the exact live turn. */
export function control(input: string): "stop" | "status" | "amend" | "protected" | "other" {
  const text = input.trim().replace(/[.!? ]+$/u, "");
  if (stop.test(text)) return "stop";
  const request = text.replace(/^(?:actually|please|status and),? /iu, "");
  if (protectedReply.test(request)) return "protected";
  if (progressQuery.test(request) || receiptQuery.test(request)) return "status";
  if (mutation.test(request) && (/^actually\b/iu.test(text) || correction.test(request)))
    return "protected";
  if (correction.test(request) || /^actually,? (?:use|search|look|include|check)\b/iu.test(text))
    return "amend";
  return "other";
}

interface Task {
  source: string;
  owner: string;
  thread: string;
  organizer: boolean;
  at: number;
  turn?: string | undefined;
  progress?: Progress | undefined;
  done?: boolean | undefined;
  objective?: string | undefined;
}

type Viewer = "public" | "requester" | "organizer" | "internal";

function phase(task: Task) {
  if (task.done) return "I've finished responding.";
  if (task.progress?.blocked) return "I'm waiting for input.";
  return task.turn ? "I was still working on it at my last check." : "It's queued.";
}

/** Only these two public sources can confirm a lookup. A successful shell command proves no effect. */
function findings(progress: Progress, privileged: boolean) {
  const lines = [];
  const records = progress.milestones;
  const checked = (activity: "cms" | "discord" | "workspace") =>
    records.some((item) => item.activity === activity && item.state === "confirmed");
  const sources = [];
  if (checked("cms")) sources.push("the website");
  if (checked("discord")) sources.push("Discord events");
  if (sources.length) lines.push("I checked " + sources.join(" and ") + ".");
  if (privileged && checked("workspace")) lines.push("I finished a step in the workspace.");
  const latest = records.at(-1);
  const next = latest?.activity === "cms" ? "the website" : "Discord events";
  if (latest?.activity === "cms" || latest?.activity === "discord") {
    if (latest.state === "planned") lines.push("I plan to check " + next + ".");
    if (latest.state === "started") lines.push("I started checking " + next + ".");
    if (latest.state === "attempted")
      lines.push("I tried to check " + next + ". I don't have a result yet.");
  }
  if (records.some((item) => item.state === "failed")) lines.push("At least one step failed.");
  if (records.some((item) => item.state === "unknown"))
    lines.push("I can't verify one result. Check it before trying again.");
  return lines;
}

/** Shared Discord replies must omit private objectives, raw outputs, identifiers and diagnostics. */
export function status(task: Task, viewer: Viewer, question: string): string {
  if (/\b(?:email|mail|sent|send)\b/iu.test(question)) return "I can't confirm it was sent.";
  if (
    receiptQuery.test(question.trim().replace(/^(?:actually|please),? /iu, "")) ||
    /\b(?:roles?|publishing|published|posted)\b/iu.test(question)
  )
    return "I can't confirm that happened.";
  const lines = [phase(task)];
  const projection = task.progress;
  if (projection) {
    lines.push(
      ...findings(projection, viewer === "internal" || (task.organizer && viewer === "organizer")),
    );
    if (viewer === "requester" && projection.changes) lines.push("I received your change.");
    if (viewer === "internal") lines.push("Revision " + projection.revision + ".");
  }
  const updated = Math.floor(Math.max(projection?.updatedAt ?? 0, task.at) / 1000);
  lines.push("Last update <t:" + updated + ":R>.");
  return lines.join(" ");
}
