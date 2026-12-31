/** @fileoverview Send new verified observations to the conversation model. Keep tool output inside Eve. */

import type { Progress } from "../lib/progress.ts";
import type { Ready, Running } from "./work.ts";

/** Compare saved receipts across polls and restarts.
 * @see ../../../AGENTS.md#conversation-routing
 */
export function notice(job: Ready | Running, previous: Progress | undefined) {
  const quiet = { kind: "quiet" } as const;
  if (
    job.phase !== "running" ||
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
  const results = job.progress.milestones
    .filter(
      (item) =>
        item.state === "confirmed" &&
        !previous?.milestones.some(
          (seen) =>
            seen.state === item.state && seen.activity === item.activity && seen.at === item.at,
        ),
    )
    .map(({ activity, count, lookup }) => ({ activity, count, lookup }));
  const files = job.progress.artifacts
    ?.filter(
      (part) =>
        !previous?.artifacts?.some((old) => old.name === part.name && old.size === part.size),
    )
    .map((part) => part.name.split(".").at(-1));
  if (!results.length && !files?.length) return quiet;
  return {
    kind: "consider" as const,
    context: {
      objective: job.objective,
      elapsedSeconds: Math.round((Date.now() - job.notices.at) / 1000),
      previous: job.notices.last,
      results,
      files,
    },
  };
}

export type Update = Exclude<ReturnType<typeof notice>, { kind: "quiet" }>;
