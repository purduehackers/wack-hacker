/** @fileoverview The daemon admits one Discord message and polls for its committed answer. */

import { timingSafeEqual } from "node:crypto";

import { Result } from "better-result";
import { defineChannel, POST } from "eve/channels";
import {
  activeTurn,
  emptySessionView,
  foldEvents,
  openInteractions,
  position,
  type ReceivedEvent,
  reply,
  type SessionView,
  type TurnObservation,
  turns,
} from "eve/events";
import type { Session } from "eve/sessions";
import { z } from "zod";

import { discordAuth, recheckCapability } from "../../lib/access.ts";
import type { Progress } from "../../lib/progress.ts";
import { address, type Amendment, operation, type Subject } from "../../lib/wire.ts";
import { historySources } from "../lib/alexandria.ts";
import { artifactReceipts } from "../lib/artifacts.ts";
import { requestStop, expireReview, pendingApproval, respond } from "../lib/interactions.ts";
import { captureTurn } from "../lib/memory/receipts.ts";
import { project } from "../lib/progress.ts";
import { reconcileTurn } from "../lib/providers/reconcile.ts";
import { answerQuestion, pendingQuestion } from "../lib/question.ts";
import { changes, answerMemory, updateKind } from "../lib/updates.ts";
import { followup, prepareUploads } from "../lib/uploads.ts";
import { auditTurn } from "../tools/list_audit_log.ts";

function authorized(request: Request) {
  const secret = process.env.AGENT_INGRESS_SECRET;
  if (!secret || secret.length < 32) return false;
  const token = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + secret);
  return token.length === expected.length && timingSafeEqual(token, expected);
}

/** Eve accepts some typed options automatically. Always use the explicit interaction routes. */
async function held(session: Session, source: string) {
  const state = await session.getTurnState();
  if (state.status === "idle") return "admit" as const;
  const events = await Array.fromAsync(session.stream({ follow: false }));
  const view = foldEvents(emptySessionView(), events);
  if (!openInteractions(view).length) return "admit" as const;
  await expireReview(session, view, events);
  await pendingQuestion(session, view, events);
  return turns(view).some((item) => item.metadata?.source === source)
    ? Response.json({ kind: "pending", session: session.id })
    : Response.json({ kind: "rejected" });
}

/** A fragment group has no single evidence link that can prove or revoke its entire text. */
async function prepare(op: Extract<z.output<typeof operation>, { action: "start" }>) {
  const base = discordAuth(op);
  const auth = {
    ...base,
    attributes: { ...base.attributes, discordDispatchId: op.source, discordMessageId: op.source },
  };
  const uploads = await prepareUploads({
    ...op,
    workspace: !!op.files?.length && (await recheckCapability(auth, "workspace.virtual")),
  });
  const text = [op.text, uploads.text].filter(Boolean).join("\n\n");
  const origin = op.origin
    ? JSON.stringify({
        ...op.origin,
        speaker: op.owner,
        source: op.source,
        destination: op.thread,
      })
    : "";
  const metadata = {
    source: op.source,
    ...(op.recap && { recap: "true" }),
    request: (op.singleSource ?? true) ? op.text : "",
    channel: op.origin?.channel ?? op.thread,
    evidence: op.evidence ?? "",
    memory: JSON.stringify(op.memory ?? []),
    origin,
  };
  return { text, files: uploads.files, metadata, auth };
}

/** Keep the source IDs so the gateway can check access before sending the answer. */
async function completed(
  view: SessionView,
  task: TurnObservation,
  op: Subject & { session: string },
  progress: Progress,
) {
  await Result.tryPromise(() => reconcileTurn(view, op, task.turnId));
  if (task.outcome === "cancelled")
    return Response.json({ kind: "answer", text: "Stopped.", progress });
  if (task.outcome !== "completed") return Response.json({ kind: "lost", reason: "worker" });
  const text = reply(view, task.turnId)
    .filter((p) => p.kind === "text" && p.phase === "reply" && !p.interrupted)
    .map((p) => z.string().safeParse(p.value).data ?? "")
    .join("");
  const history = historySources(view, task.turnId);
  const memory = answerMemory(view);
  const files = artifactReceipts(view, op.session, task.turnId);
  if (Result.isError(files)) return Response.json({ kind: "lost", reason: "files" });
  if (memory === "unverified") return Response.json({ kind: "lost", reason: "memory" });
  if (history && !history.length) return Response.json({ kind: "lost", reason: "history" });
  if (!text.trim()) return Response.json({ kind: "lost", reason: "reply" });
  await Result.tryPromise(() => captureTurn(op, task, text, view));
  return Response.json({ kind: "answer", text, progress, history, memory, artifacts: files.value });
}

/** A later writer sees the earlier proposal even when both read the same revision. */
async function amend(
  session: Session,
  view: SessionView,
  input: Extract<z.output<typeof operation>, { action: "amend" }>,
) {
  const { files: _files, ...op } = input;
  const rejected = Response.json({ kind: "rejected" });
  /** The correction ID survives changes to signed attachment URLs. */
  const receipt = (entry?: Amendment) =>
    entry?.source === op.source && entry.correction === op.correction
      ? Response.json({ kind: "amended", revision: op.revision + 1 })
      : rejected;
  if (op.actor !== op.owner || op.source === op.correction) return rejected;
  const { entries } = changes(view, session.id, op.turn);
  if (entries[op.revision]) return receipt(entries[op.revision]);
  const task = activeTurn(view);
  if (
    task?.turnId !== op.turn ||
    task.metadata?.source !== op.source ||
    openInteractions(view).length ||
    op.revision !== entries.length ||
    entries.some((e) => e.correction === op.correction)
  )
    return rejected;
  const staged = await followup(input);
  if (staged.isErr()) return Response.json({ kind: "rejected", reason: "files" });
  const recorded = await Result.tryPromise(async () => {
    await session.emitData(updateKind, { ...op, text: staged.value });
    const tail = await Array.fromAsync(
      session.stream({ follow: false, startIndex: position(view) }),
    );
    return changes(foldEvents(view, tail), session.id, op.turn).entries[op.revision];
  });
  return Result.isOk(recorded) ? receipt(recorded.value) : rejected;
}

/** Questions and approvals pause the current task until the matching response arrives. */
async function inspect(
  session: Session,
  view: SessionView,
  op: Extract<z.output<typeof operation>, { action: "read" | "stop" }>,
  events: readonly ReceivedEvent[],
) {
  const task = turns(view).find((item) => item.metadata?.source === op.source);
  if (op.action === "stop" && (await requestStop(session, task, op)) === "rejected")
    return Response.json({ kind: "rejected" });
  if (!task) return Response.json({ kind: "pending", session: session.id });
  const updates = changes(view, session.id, task.turnId);
  const progress = project(view, task, updates);
  if (task.status === "running") {
    const turn = task.turnId;
    if (op.action === "stop") progress.phase = "cancellation-requested";
    const approval =
      progress.phase === "waiting-for-approval" && op.action === "read"
        ? await pendingApproval(session, view, op, events)
        : undefined;
    if (approval === "unavailable") return Response.json({}, { status: 503 });
    const question =
      progress.phase === "waiting-for-input"
        ? await pendingQuestion(session, view, events, op.source)
        : undefined;
    return Response.json({
      kind: "pending",
      session: session.id,
      turn,
      progress,
      corrections: updates.entries
        .filter(
          (entry) =>
            entry.source === op.source &&
            entry.owner === op.owner &&
            entry.parent === op.parent &&
            entry.thread === op.thread &&
            entry.organizer === op.organizer,
        )
        .map(({ revision, text }) => ({ revision: revision + 1, text })),
      question: question === "closed" ? undefined : question,
      approval: approval === "closed" ? undefined : approval,
    });
  }
  return completed(view, task, op, progress);
}

/** An old feedback button cannot close a newer turn or a pending review. */
async function finish(
  session: Session,
  view: SessionView,
  op: Extract<z.output<typeof operation>, { action: "finish" }>,
) {
  const last = turns(view).at(-1);
  if (
    !last ||
    last.turnId !== op.turn ||
    last.metadata?.source !== op.source ||
    activeTurn(view) ||
    openInteractions(view).length ||
    (await session.getTurnState()).status !== "idle"
  )
    return Response.json({ kind: "rejected" });
  await session.end({ reason: "Marked complete in Discord" });
  return Response.json({ kind: "answer", text: "Done." });
}

export default defineChannel({
  turnPolicy: "queue",
  routes: [
    POST("/discord", async (request, { from, resolveSession }) => {
      if (!authorized(request)) return Response.json({}, { status: 401 });
      const raw = await Result.tryPromise(async (): Promise<unknown> => request.json());
      if (Result.isError(raw)) return Response.json({}, { status: 400 });
      const input = operation.safeParse(raw.value);
      if (!input.success) return Response.json({}, { status: 400 });
      const op = input.data;
      const key = address(op, op.action === "start" && op.isolated);
      let session = await resolveSession(key);
      if (op.action === "start") {
        const busy = session && (await held(session, op.source));
        if (busy && busy !== "admit") return busy;
        const { text, files, metadata, auth } = await prepare(op);
        const accepted = await from(key).send([{ type: "text", text }, ...files], {
          idempotencyKey: op.source,
          answerText: "Discord message " + op.source,
          metadata,
          auth,
        });
        return Response.json({ kind: "pending", session: accepted.sessionId });
      }
      if (op.action === "audit" || session?.id !== op.session) {
        const fork = await resolveSession(address(op, true));
        if (fork) session = fork;
      }
      if (!session || (op.action !== "audit" && session.id !== op.session))
        return Response.json({ kind: "lost" });
      const events = await Array.fromAsync(
        session.stream({ follow: false, signal: request.signal }),
      );
      const view = foldEvents(emptySessionView(), events);
      if (op.action === "audit")
        return Response.json(
          await auditTurn(op, { sessionId: session.id, tasks: turns(view) }, request.signal),
        );
      if (op.action === "finish") return finish(session, view, op);
      if (op.action === "amend") return amend(session, view, op);
      if (op.action === "respond") return respond(session, view, op);
      if (op.action === "answer-question") return answerQuestion(session, view, op, events);
      return inspect(session, view, op, events);
    }),
  ],
});
