/** @fileoverview The router supplies intent. Only Eve's committed observations can report results. */

import type { Progress } from "../lib/progress.ts";
import type { Ready, Running } from "./work.ts";

const labels = new Map<string, string>([
  ["cms", "the website"],
  ["discord", "Discord events"],
  ["history", "past Discord messages"],
  ["web", "public sources"],
]);

const join = new Intl.ListFormat("en");

function milestone(progress: Progress, since: number, sent: string[]) {
  const files = progress.artifacts;
  if (files?.length && !sent.includes("files")) {
    const format = files[0]?.name.split(".").at(-1)?.toUpperCase();
    const target = files.length === 1 && format ? "the " + format : files.length + " files";
    return { keys: ["files"], text: "I've got " + target + " ready to attach." };
  }

  const facts = progress.milestones.filter(
    (item) => item.at > since && item.state === "confirmed" && !sent.includes(item.activity),
  );
  const sources = [...labels].filter(([key]) => facts.some((item) => item.activity === key));
  if (!sources.length) return { keys: [], text: "" };
  return {
    keys: sources.map(([key]) => key),
    text: "I checked " + join.format(sources.map(([, label]) => label)) + ".",
  };
}

/** Wait for Eve to admit the job. A queued follow-up may never run. */
export function notice(job: Ready | Running, now: number) {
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
    return { kind: "announce" as const, text, state: { at: now, sent: [] } };
  }
  if (!job.turn || !job.progress) return quiet;
  const { at, sent } = job.notices;
  if (now - at < 12_000 || (job.recap && sent.length)) return quiet;
  const update = milestone(job.progress, at, sent);
  if (!update.keys.length) return quiet;
  return {
    kind: "announce" as const,
    text: update.text,
    state: { at: now, sent: [...sent, ...update.keys] },
  };
}
