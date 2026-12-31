/** @fileoverview The router supplies intent. Only Eve's committed observations can report results. */

import type { Progress } from "../lib/progress.ts";
import type { Ready, Running } from "./work.ts";

const checking = new Map<string, string>([
  ["cms", "the website"],
  ["discord", "Discord events"],
  ["history", "past Discord messages"],
  ["web", "public sources"],
]);

const join = new Intl.ListFormat("en");

function milestone(progress: Progress, since: number, sent: string[], now: number, recap: boolean) {
  const files = progress.artifacts;
  if (files?.length && !sent.includes("files")) {
    const format = files[0]?.name.split(".").at(-1)?.toUpperCase();
    const target = files.length === 1 && format ? "the " + format : files.length + " files";
    return { keys: ["files"], text: "I've got " + target + " ready to attach." };
  }

  const latest = progress.milestones.at(-1);
  const facts = progress.milestones.filter(
    (item) => item.at > since && item.state === "confirmed" && !sent.includes(item.activity),
  );
  const sources = [...checking].filter(([key]) => facts.some((item) => item.activity === key));
  if (sources.length)
    return {
      keys: sources.map(([key]) => key),
      text: "I checked " + join.format(sources.map(([, label]) => label)) + ".",
    };
  if (
    latest &&
    facts.includes(latest) &&
    (latest.activity === "native" || latest.activity === "workspace")
  )
    return {
      keys: ["workspace", "native"],
      text: "The last workspace step finished. I'm still working on the rest.",
    };
  return interim(latest, since, sent, now, recap);
}

/** Allow one check-in for unconfirmed activity. Only new results merit further updates. */
function interim(
  latest: Progress["milestones"][number] | undefined,
  since: number,
  sent: string[],
  now: number,
  recap: boolean,
) {
  const quiet = { keys: [], text: "" };
  if (sent.includes("waiting")) return quiet;
  const keys = ["waiting"];
  if (!recap && latest && latest.at > since && !sent.includes(latest.activity)) {
    const source = checking.get(latest.activity);
    if (source && latest.state === "started") return { keys, text: "I'm checking " + source + "." };
    if (latest.state === "started" && latest.activity === "native")
      return { keys, text: "The command is still running on my computer." };
    if (latest.state === "attempted" && latest.activity === "web")
      return { keys, text: "I tried a web search and couldn't verify the result." };
    if (latest.state === "failed" && source)
      return { keys, text: "I couldn't check " + source + "." };
  }
  if (now - since >= 30_000 && (!latest || latest.at <= since))
    return { keys, text: "This is taking a bit. I'm still on it." };
  return quiet;
}

/** A short thread recap needs at most one check-in after the acknowledgement. */
export function notice(job: Ready | Running, now: number) {
  const quiet = { kind: "quiet" } as const;
  if (job.phase === "ready" && !job.notices) {
    const title = job.objective;
    const text =
      title && title !== "Project discussion"
        ? "I'll " + title.charAt(0).toLowerCase() + title.slice(1) + "."
        : "I'm on it.";
    return { kind: "announce" as const, text, state: { at: now, sent: [] } };
  }
  if (
    job.phase !== "running" ||
    !job.turn ||
    job.progress?.phase !== "running" ||
    job.progress.blocked
  )
    return quiet;
  const { at, sent } = job.notices ?? { at: job.at, sent: [] };
  if (now - at < 12_000 || (job.recap && sent.length)) return quiet;
  const update = milestone(job.progress, at, sent, now, !!job.recap);
  if (!update.keys.length) return quiet;
  return {
    kind: "announce" as const,
    text: update.text,
    state: { at: now, sent: [...sent, ...update.keys] },
  };
}
