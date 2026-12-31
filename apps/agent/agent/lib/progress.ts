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

import { guildId } from "../../lib/access.ts";
import { settlement } from "../../lib/approvals.ts";
import { discordHistory } from "../../lib/history.ts";
import { memoryKind, memoryLimits, memoryRef } from "../../lib/memory.ts";
import { discordId } from "../../lib/policy.ts";
import type { Progress } from "../../lib/progress.ts";
import { publicUrl, searchEvidence } from "../../lib/search.ts";
import { publicEvent, published } from "../connections/cms.ts";
import { archiveTools, historyReceipt, projectedSources } from "./alexandria.ts";
import { stagedFiles } from "./artifacts.ts";
import { discordEventReceipt } from "./calendar.ts";
import { commandResultSchema, writeResultSchema } from "./sandbox/operation.ts";
import type { changes } from "./updates.ts";

type Milestone = Progress["milestones"][number];
const commandReceipt = commandResultSchema.extend({ status: z.literal("completed") });
const replay = z.strictObject({ status: z.literal("recorded"), exitCode: z.int() });
const refused = z.strictObject({ status: z.enum(["denied", "unavailable", "busy"]) });
const proposal = memoryRef.extend({ status: z.literal("proposed") });
const listInput = z.strictObject({ list: z.enum(["verified", "disputed"]).optional() });
const pendingReviews = z.strictObject({
  status: z.enum(["pending", "verified", "disputed"]),
  candidates: z.array(memoryRef.extend({ kind: memoryKind })).max(memoryLimits.items),
});
const events = z.strictObject({ events: z.array(z.string().min(1)) });
const scheduled = z.strictObject({
  events: z.array(z.object({ id: discordId, guild_id: z.literal(guildId) })),
});
const failedRead = z.union([
  z.object({ isError: z.literal(true) }),
  z.object({ ok: z.literal(false) }),
  z.object({ error: z.union([z.string().min(1), z.object({ message: z.string().optional() })]) }),
]);

function kind({ name, input }: CallObservation): Milestone["activity"] {
  if (name === "cms__findEvents" || name === "public_events") return "cms";
  if (name === "discord__list_events" || name === "discord_events") return "discord";
  if (name === "write_file" || name === "bash") return "workspace";
  if (archiveTools.has(name) || discordHistory.has(name) || name === "search_history")
    return "history";
  if (name === "exa__web_search_exa" || name === "exa__web_fetch_exa") return "web";
  if (name === "remember") return "memory";
  if (name === "native") return "native";
  if (name === "organizer_action") return "action";
  if (name === "reminder" && !z.object({ action: z.literal("list") }).safeParse(input).success)
    return "action";
  if (name === "review_memory") return listInput.safeParse(input).success ? "memory" : "action";
  return "tool";
}

/** A replay can prove the native exit code even when the original output is gone. */
function command(call: CallObservation): Milestone["state"] {
  const receipt = commandReceipt.safeParse(call.output).data;
  const prior = call.name === "native" ? replay.safeParse(call.output).data : undefined;
  const code = receipt?.exitCode ?? prior?.exitCode;
  if (code !== undefined) return code === 0 ? "confirmed" : "failed";
  return refused.safeParse(call.output).success ? "failed" : "unknown";
}

/** Event providers can return errors in the payload of a completed call. */
function lookup(
  call: CallObservation,
  activity: "cms" | "discord" | "history",
): Milestone["state"] {
  if (failedRead.safeParse(call.output).success) return "failed";
  if (activity === "history")
    return call.name === "search_history" && historyReceipt.safeParse(call.output).success
      ? "confirmed"
      : "unknown";
  if (call.name === "public_events")
    return published.safeParse(call.output).success ? "confirmed" : "unknown";
  if (call.name === "discord_events")
    return discordEventReceipt.safeParse(call.output).success ? "confirmed" : "unknown";
  if (events.safeParse(call.output).success) return "confirmed";
  if (activity === "discord" && scheduled.safeParse(call.output).success) return "confirmed";
  if (activity === "cms" && publicEvent(call.output).type === "json") return "confirmed";
  return "unknown";
}

/** Listing references cannot prove that an organizer proposed or verified a memory. */
function memory(call: CallObservation): Milestone["state"] {
  if (call.name === "review_memory") {
    if (pendingReviews.safeParse(call.output).success) return "confirmed";
    return settlement.safeParse(call.output).data?.status === "failed" ? "failed" : "unknown";
  }
  if (proposal.safeParse(call.output).success) return "confirmed";
  return refused.safeParse(call.output).success ? "failed" : "unknown";
}

/** Exa MCP supplies a page heading or a search result title followed by its URL. */
function webEvidence(output: unknown) {
  const text = z.string().safeParse(output);
  if (!text.success) return searchEvidence(output).length > 0;
  const header = /^(?:Title: |# )\S[^\n]*\r?\nURL: (\S+)\r?\n\s*\S/u.exec(text.data);
  return !!header && publicUrl.safeParse(header[1]).success;
}

/** Only the corresponding adapter can vouch for the output of a completed call. */
function result(call: CallObservation, activity: Milestone["activity"]): Milestone["state"] {
  if (activity === "web") {
    if (failedRead.safeParse(call.output).success) return "failed";
    return webEvidence(call.output) ? "confirmed" : "attempted";
  }
  if (activity === "action") return settlement.safeParse(call.output).data?.status ?? "unknown";
  if (activity === "memory") return memory(call);
  if (activity === "history" || activity === "cms" || activity === "discord")
    return lookup(call, activity);
  if (call.name === "bash" || activity === "native") return command(call);
  if (call.name === "write_file" && writeResultSchema.safeParse(call.output).success)
    return "confirmed";
  return "unknown";
}

/** A tool exception after dispatch leaves the provider outcome unresolved. */
function outcome(call: CallObservation, activity: Milestone["activity"]): Milestone["state"] {
  if (call.state === "failed")
    return activity === "action" || activity === "native" ? "unknown" : "failed";
  if (call.state === "rejected") return "failed";
  if (call.state === "requested" || call.state === "approval") return "planned";
  if (call.state === "running") return "started";
  if (call.state === "blocked") return "attempted";
  if (call.state !== "completed" || call.outcome !== "completed" || call.error) return "unknown";
  return result(call, activity);
}

/** Keep exact tool names inside Eve. The gateway only receives coarse activity categories. */
export function milestone(call: CallObservation, view?: SessionView): Milestone {
  const activity = kind(call);
  const entry: Milestone = {
    activity,
    state: outcome(call, activity),
    at: Date.parse(call.endedAt ?? call.startedAt ?? "") || 0,
  };
  if (
    activity === "history" &&
    view &&
    call.state === "completed" &&
    call.outcome === "completed" &&
    !call.error
  ) {
    const sources = projectedSources(view, call.callId);
    if (sources?.length) entry.count = sources.length;
    if (sources)
      entry.state = sources.length
        ? "confirmed"
        : failedRead.safeParse(call.output).success
          ? "failed"
          : "attempted";
  }
  if (activity === "web" && entry.state === "confirmed") {
    const count = searchEvidence(call.output).length;
    if (count) entry.count = count;
  }
  if (activity === "memory" && call.name === "review_memory") entry.lookup = true;
  return entry;
}

/** A pending interaction belongs to exactly one active turn. */
function phase(view: SessionView, task: TurnObservation): Progress["phase"] {
  if (task.status === "settled") return task.outcome ?? "lost";
  const pending = openInteractions(view).filter((item) => item.turnId === task.turnId);
  if (pending.some((item) => item.request.kind === "approval")) return "waiting-for-approval";
  return pending.length ? "waiting-for-input" : "running";
}

/** Use event order for revisions. Wall clocks only serve display. */
export function project(
  view: SessionView,
  task: TurnObservation,
  updates: ReturnType<typeof changes>,
): Progress {
  const { turnId } = task;
  const observed = calls(view, { turnId, kind: "tool" }).filter(
    (c) => !c.hidden && !c.name.startsWith("eve__"),
  );
  const artifacts = stagedFiles(observed)
    .slice(-9)
    .map(({ name, size }) => ({ name, size }));
  const milestones = observed
    .map((call) => milestone(call, view))
    .sort((a, b) => a.at - b.at)
    .slice(-12);
  const latest = runs(view, { turnId }).at(-1);
  const current = phase(view, task);
  const pendingChange = task.status === "settled" ? "no-remaining-step" : "recorded";
  return {
    revision: position(view),
    updatedAt: Math.max(
      updates.at,
      milestones.at(-1)?.at ?? 0,
      Date.parse(task.endedAt ?? latest?.endedAt ?? latest?.startedAt ?? task.startedAt ?? "") || 0,
    ),
    changes: updates.entries.length,
    ...(updates.entries.length > 0 && { changeState: updates.applied ? "applied" : pendingChange }),
    phase: current,
    blocked: current === "waiting-for-approval" || current === "waiting-for-input",
    ...(artifacts.length && { artifacts }),
    milestones,
  };
}
