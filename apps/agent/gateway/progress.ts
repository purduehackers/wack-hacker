/** @fileoverview Compare consecutive Eve snapshots. The conversation model decides which changes merit a post. */

import type { Progress } from "../lib/progress.ts";
import type { Ready, Running } from "./work.ts";

const labels = new Map<string, string>([
  ["cms", "the website"],
  ["discord", "Discord events"],
  ["history", "past Discord messages"],
  ["web", "public sources"],
]);

const join = new Intl.ListFormat("en");

function confirmed(progress?: Progress) {
  return (
    progress?.milestones.filter(
      (item) => item.state === "confirmed" && labels.has(item.activity),
    ) ?? []
  );
}

/** Compare receipts, so another result from the same source can still matter. */
function milestone(progress: Progress, previous?: Progress) {
  const prior = confirmed(previous);
  const facts = confirmed(progress).filter(
    (item) => !prior.some((seen) => seen.activity === item.activity && seen.at === item.at),
  );
  const sources = [...labels].filter(([key]) => facts.some((item) => item.activity === key));
  const updates: string[] = [];
  if (sources.length)
    updates.push("I checked " + join.format(sources.map(([, label]) => label)) + ".");
  const files = progress.artifacts;
  if (files?.length && JSON.stringify(files) !== JSON.stringify(previous?.artifacts)) {
    const format = files[0]?.name.split(".").at(-1)?.toUpperCase();
    const target = files.length === 1 && format ? "the " + format : files.length + " files";
    updates.push("I've got " + target + " ready to attach.");
  }
  return updates.join(" ");
}

/**
 * Wait for admission. Persist each new snapshot even when the model chooses silence.
 * @see ../../../AGENTS.md#conversation-routing
 */
export function notice(job: Ready | Running, previous: Progress | undefined) {
  const quiet = { kind: "quiet" } as const;
  if (
    job.phase === "ready" ||
    job.progress?.blocked ||
    (job.progress && job.progress.phase !== "running")
  )
    return quiet;
  if (!job.notices) {
    const title = job.objective;
    const text =
      title && title !== "Project discussion"
        ? "I'll " + title.charAt(0).toLowerCase() + title.slice(1) + "."
        : "I'm on it.";
    return { kind: "announce" as const, text };
  }
  if (!job.turn || !job.progress) return quiet;
  const text = milestone(job.progress, previous);
  if (!text) return quiet;
  return {
    kind: "consider" as const,
    text,
    context: {
      objective: job.objective,
      elapsedSeconds: Math.round((Date.now() - job.notices.at) / 1000),
      previous: previous && milestone(previous),
      update: text,
    },
  };
}
