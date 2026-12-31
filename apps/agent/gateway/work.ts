/** @fileoverview Persist each boundary so a restarted daemon resumes the same request or reply. */

import { Result } from "better-result";
import { z } from "zod";

import { artifacts } from "../lib/artifacts.ts";
import { historySource } from "../lib/history.ts";
import { memoryRef } from "../lib/memory.ts";
import { progress } from "../lib/progress.ts";
import { corrections, operation, question, response, subject, type Stop } from "../lib/wire.ts";
import type { Ledger } from "./ledger.ts";
import type { Settings } from "./settings.ts";

const base = subject.omit({ thread: true, organizer: true }).extend({
  channel: z.string(),
  at: z.int(),
  branch: z.string().optional(),
});
const request = base.extend({
  reference: subject.shape.source.optional(),
  fragments: z.array(subject.shape.source).max(11).optional(),
  implicit: z.boolean().optional(),
  // Older gateways stored this hint in pending rows. The router now interprets the conversation.
  ambiguous: z.boolean().optional(),
});
const destination = {
  thread: z.string(),
  organizer: z.boolean(),
  memory: z.array(memoryRef).max(8).optional(),
};
// Older rows also stored a list of source categories. The saved projection now identifies each result.
const notices = z.object({ at: z.int().nonnegative(), last: z.string().optional() }).optional();
const snapshot = base.extend({
  ...destination,
  objective: z.string().max(80).optional(),
  progress: progress.optional(),
});
export const work = z.discriminatedUnion("phase", [
  request.extend({
    phase: z.literal("received"),
    answerTo: question.shape.id.optional(),
    control: z.literal(["stop", "amend"]).optional(),
    target: z
      .strictObject({
        source: z.string(),
        session: z.string(),
        turn: z.string().optional(),
        revision: z.int(),
      })
      .optional(),
  }),
  request.extend({
    phase: z.literal("ready"),
    isolated: z.literal(true).optional(),
    recap: z.literal(true).optional(),
    notices,
    ...destination,
    objective: z.string(),
  }),
  snapshot.extend({
    phase: z.literal("running"),
    recap: z.literal(true).optional(),
    notices,
    prompt: question.shape.id.optional(),
    session: z.string(),
    accepted: z.int().optional(),
    corrections: corrections.optional(),
    turn: z.string().optional(),
  }),
  snapshot.extend({
    phase: z.literal("paint"),
    audit: z.literal(true).optional(),
    session: z.string().optional(),
    turn: z.string().optional(),
    artifacts: artifacts.optional(),
    history: z.array(historySource).optional(),
    text: z.string(),
    attempt: z.int().optional(),
    question: z.boolean().optional(),
  }),
]);
export type Work = z.output<typeof work>;
export type Received = Extract<Work, { phase: "received" }>;
export type Ready = Extract<Work, { phase: "ready" }>;
export type Running = Extract<Work, { phase: "running" }>;
export type Final = Extract<Work, { phase: "paint" }>;

/** Reject unreadable rows without substituting an identity or sending a new request. */
export function decode(value: string) {
  const parsed = Result.try((): unknown => JSON.parse(value));
  return work.safeParse(Result.isOk(parsed) ? parsed.value : value);
}

/** Apply one ordering to pending jobs, even if Redis changes hash iteration order. */
export function before(a: string, b: string) {
  return a.padStart(20, "0") < b.padStart(20, "0");
}

/** Only a direct request in a thread can refer to a different speaker's live task. */
function activeTasks(records: Work[], job: Received) {
  const shared = job.channel !== job.parent && (!job.implicit || !!job.answerTo);
  return records.filter(
    (item): item is Running =>
      item.phase === "running" &&
      item.thread === job.channel &&
      item.parent === job.parent &&
      (shared || item.owner === job.owner),
  );
}

/** Store only the confirmed revision of the requester's own running turn. */
export function withCorrection(
  job: Running,
  target: Pick<Running, "session" | "source" | "owner" | "turn">,
  revision: number,
  text: string,
) {
  if (
    job.session !== target.session ||
    job.source !== target.source ||
    job.owner !== target.owner ||
    !target.turn ||
    (job.turn && job.turn !== target.turn) ||
    Math.max(job.accepted ?? 0, job.corrections?.at(-1)?.revision ?? 0) >= revision
  )
    return job;
  return {
    ...job,
    turn: target.turn,
    accepted: revision,
    corrections: [...(job.corrections ?? []), { revision, text }],
  };
}

/** Pin the turn before routing. A pin identifies a target without granting control. */
export function pin(job: Received, records: Work[], replySource?: string) {
  const eligible = activeTasks(records, job);
  const own = eligible.filter((item) => item.owner === job.owner);
  const matches = job.answerTo
    ? eligible.filter((item) => item.prompt === job.answerTo)
    : job.reference
      ? eligible.filter((item) => item.source === job.reference || item.source === replySource)
      : own.length
        ? own
        : eligible;
  const current = matches[0];
  if (matches.length === 1 && current && before(current.source, job.source)) {
    job.target = {
      source: current.source,
      session: current.session,
      turn: current.turn,
      revision: Math.max(current.accepted ?? 0, current.progress?.changes ?? 0),
    };
  }
}

/** A pending read alone does not confirm that Eve accepted the stop. */
export function stopRequested(op: Stop, receipt: z.output<typeof response>) {
  return (
    receipt.kind === "pending" &&
    receipt.session === op.session &&
    receipt.turn === op.turn &&
    receipt.progress?.phase === "cancellation-requested"
  );
}

/** Read the admitted session after a restart. A stale stop cannot reach the next turn. */
export function command(job: Running, stop = false): z.output<typeof operation> {
  const { source, parent, owner, thread, organizer, session } = job;
  const scope = {
    source,
    parent,
    owner,
    thread,
    organizer,
    session,
  };
  if (stop && job.turn) return { ...scope, action: "stop", turn: job.turn };
  return { ...scope, action: "read" };
}

/** A binding always points at the agent from the daemon's own deployment. */
export async function contact(config: Settings, body: z.output<typeof operation>) {
  return Result.tryPromise(async () => {
    const endpoint = URL.parse("discord", config.EVE_SERVICE_URL);
    if (!endpoint) return response.safeParse({});
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: "Bearer " + config.AGENT_INGRESS_SECRET,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) return response.safeParse({});
    return response.safeParse(await res.json());
  });
}

/** Check the authenticated service binding without sending a turn. A bot ID cannot be a text channel. */
export async function checkBinding(config: Settings) {
  const bot = config.DISCORD_BOT_CLIENT_ID;
  const probe = await contact(config, {
    action: "read",
    source: bot,
    owner: bot,
    parent: bot,
    thread: bot,
    organizer: false,
    session: "binding-check",
  });
  return Result.isOk(probe) && probe.value.success && probe.value.data.kind === "lost";
}

function sameTurn(job: Running, receipt: { session: string; turn?: string | undefined }) {
  return job.session === receipt.session && (!job.turn || job.turn === receipt.turn);
}

/** Keep the waiting question pinned to the exact response that reported the pause. */
function pending(
  job: Ready | Running,
  target: z.output<typeof snapshot>,
  result: Extract<z.output<typeof response>, { kind: "pending" }>,
): Ready | Running {
  if (job.phase === "running" && !sameTurn(job, result)) return job;
  const previous = job.phase === "running" ? job.corrections : undefined;
  const current = result.corrections;
  const changes =
    (current?.at(-1)?.revision ?? 0) >= (previous?.at(-1)?.revision ?? 0) ? current : previous;
  return {
    ...target,
    phase: "running",
    recap: job.recap,
    notices: job.notices,
    session: result.session,
    turn: result.turn,
    prompt:
      result.progress?.phase === "waiting-for-input" && !result.approval
        ? result.question?.id
        : undefined,
    accepted: job.phase === "running" ? job.accepted : undefined,
    ...(changes?.length && { corrections: changes }),
  };
}

const failures = {
  session: "I lost the session for this task. I can't verify its outcome.",
  worker: "The worker stopped before it could finish the task.",
  files: "I couldn't verify the files for this reply, so I held them back.",
  reply: "The task ended without a readable answer.",
  history: "I couldn't recheck the Discord messages used for this answer.",
  memory: "I couldn't recheck the saved information used for this answer.",
};

/** Never regress a projection or replace a live turn with a late queue acknowledgement. */
export function advance(job: Ready | Running, result: z.output<typeof response>): Work {
  if (result.kind === "amended" || result.kind === "rejected" || result.kind === "audit")
    return job;
  if (
    result.kind === "answer" &&
    result.artifacts &&
    (job.phase !== "running" || !sameTurn(job, result.artifacts))
  )
    return job;
  const prior = job.phase === "running" ? job.progress : undefined;
  if (prior?.phase === "cancellation-requested" && result.kind === "pending") return job;
  const state =
    result.kind === "lost"
      ? prior && { ...prior, blocked: false, phase: "lost" as const }
      : (result.progress ?? prior);
  if (prior && state && state.revision < prior.revision) return job;
  const { source, parent, owner, channel, thread, organizer, at, branch, objective } = job;
  const target = {
    source,
    parent,
    owner,
    channel,
    thread,
    organizer,

    at,
    branch,
    objective,
    memory: result.kind === "answer" ? (result.memory ?? job.memory) : job.memory,
    progress: state,
  };
  if (result.kind === "pending") return pending(job, target, result);
  const text = result.kind === "answer" ? result.text : failures[result.reason ?? "session"];
  return {
    ...target,
    phase: "paint",
    ...(job.phase === "running" &&
      result.kind === "answer" && { session: job.session, turn: job.turn }),
    text,
    artifacts: result.kind === "answer" ? result.artifacts : undefined,
    history: result.kind === "answer" ? result.history : undefined,
  };
}

const delivered = snapshot.extend({ replyId: subject.shape.source.optional() });

/** A direct reply to the final Discord message can safely identify the original source. */
export async function latest(ledger: Ledger, thread: string) {
  const key = "task:" + thread;
  const raw = await ledger.read(key);
  const parsed = Result.try((): unknown => JSON.parse(raw ?? ""));
  const task = delivered.safeParse(Result.isOk(parsed) ? parsed.value : undefined).data;
  return { key, raw, task };
}

/** A delayed acknowledgement cannot replace a newer completed task. */
export async function remember(ledger: Ledger, job: Final, replyId?: string) {
  if (replyId && job.session && job.turn && !job.question && !job.audit) {
    const { source, parent, thread, owner, organizer, session, turn } = job;
    await ledger.cas(
      "feedback:" + replyId,
      undefined,
      JSON.stringify({
        source,
        parent,
        thread,
        owner,
        organizer,

        session,
        turn,
        action: "finish",
      }),
      7 * 24 * 60 * 60,
    );
  }
  if (!job.objective) return;
  const { key, raw, task } = await latest(ledger, job.thread);
  if (task && !before(task.source, job.source)) return;
  const { source, parent, owner, channel, thread, organizer, at, branch, objective, progress } =
    job;
  await ledger.cas(
    key,
    raw,
    JSON.stringify({
      source,
      replyId,
      parent,
      owner,
      channel,
      thread,
      organizer,

      at,
      branch,
      objective,
      progress,
    }),
    1800,
  );
}
