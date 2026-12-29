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

import { discordAuth, recheckCapability } from "../../shared/access.ts";
import type { Progress } from "../../shared/progress.ts";
import { address, type Amendment, operation, type Subject } from "../../shared/wire.ts";
import { historySources } from "../lib/alexandria.ts";
import { cancelApprovals, expireReview, pendingApproval, respond } from "../lib/interactions.ts";
import { capture, observation } from "../lib/memory/capture.ts";
import { project } from "../lib/progress.ts";
import { changes, memorySources, updateKind } from "../lib/updates.ts";
import { prepareUploads } from "../lib/uploads.ts";

function authorized(request: Request) {
  const secret = process.env.AGENT_INGRESS_SECRET;
  if (!secret || secret.length < 32) return false;
  const token = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + secret);
  return token.length === expected.length && timingSafeEqual(token, expected);
}

/** A typed option can settle an Eve interaction. Only button deliveries may do that here. */
async function held(session: Session, source: string) {
  const state = await session.getTurnState();
  if (state.status === "idle") return "admit" as const;
  const events = await Array.fromAsync(session.stream({ follow: false }));
  const view = foldEvents(emptySessionView(), events);
  if (!openInteractions(view).length) return "admit" as const;
  await expireReview(session, view, events);
  return turns(view).some((item) => item.metadata?.source === source)
    ? Response.json({ kind: "pending", session: session.id })
    : Response.json({ kind: "rejected" });
}

/** SQL deduplicates by source when the gateway has to read the same result twice. */
async function observe(op: Subject, task: TurnObservation, outcome: string) {
  const request = z.string().safeParse(task.metadata?.request).data;
  const channel = z.string().safeParse(task.metadata?.channel).data;
  if (
    request &&
    observation(request) !== "discard" &&
    (channel === op.parent || channel === op.thread) &&
    (await recheckCapability(discordAuth(op), "memory.propose"))
  )
    await Result.tryPromise(() => capture(op, { channel, request, outcome }));
}

/** A fragment group has no single evidence link that can prove or revoke its entire text. */
async function prepare(op: Extract<z.output<typeof operation>, { action: "start" }>) {
  const auth = discordAuth(op);
  const uploads = await prepareUploads({
    ...op,
    organizer:
      !!op.files?.length && op.organizer && (await recheckCapability(auth, "workspace.virtual")),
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
  op: Subject,
  progress: Progress,
) {
  if (task.outcome === "cancelled")
    return Response.json({ kind: "answer", text: "Stopped.", progress });
  if (task.outcome !== "completed") return Response.json({ kind: "lost" });
  const text = reply(view, task.turnId)
    .filter((p) => p.kind === "text" && p.phase === "reply" && !p.interrupted)
    .map((p) => z.string().safeParse(p.value).data ?? "")
    .join("");
  const history = historySources(view);
  const memory = memorySources(view);
  if (!text.trim() || (history && !history.length) || (memory && !memory.length))
    return Response.json({ kind: "lost" });
  await observe(op, task, text);
  return Response.json({ kind: "answer", text, progress, history, memory });
}

/** A later writer sees the earlier proposal even when both read the same revision. */
async function amend(session: Session, view: SessionView, op: Amendment) {
  const rejected = Response.json({ kind: "rejected" });
  const receipt = (entry?: Amendment) =>
    entry?.source === op.source && entry.correction === op.correction && entry.text === op.text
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
    entries.length >= 12 ||
    entries.some((e) => e.correction === op.correction)
  )
    return rejected;
  const recorded = await Result.tryPromise(async () => {
    await session.emitData(updateKind, op);
    const tail = await Array.fromAsync(
      session.stream({ follow: false, startIndex: position(view) }),
    );
    return changes(foldEvents(view, tail), session.id, op.turn).entries[op.revision];
  });
  return Result.isOk(recorded) ? receipt(recorded.value) : rejected;
}

/** Approvals pause the current task. A click resumes that same turn through a separate operation. */
async function inspect(
  session: Session,
  view: SessionView,
  op: Extract<z.output<typeof operation>, { action: "read" | "stop" }>,
  events: readonly ReceivedEvent[],
) {
  const task = turns(view).find((item) => item.metadata?.source === op.source);
  if (op.action === "stop" && (task?.turnId !== op.turn || task.status !== "running"))
    return Response.json({ kind: "rejected" });
  if (!task) return Response.json({ kind: "pending", session: session.id });
  const progress = project(view, task, changes(view, session.id, task.turnId));
  if (task.status === "running") {
    const turn = task.turnId;
    if (op.action === "stop") {
      await session.cancel({ turnId: turn });
      progress.phase = "cancellation-requested";
      await cancelApprovals(session.id, turn);
    }
    const approval =
      progress.blocked && op.action === "read"
        ? await pendingApproval(session, view, op, events)
        : undefined;
    if (approval === "unavailable") return Response.json({}, { status: 503 });
    return Response.json({
      kind: "pending",
      session: session.id,
      turn,
      progress,
      approval: approval === "closed" ? undefined : approval,
    });
  }
  return completed(view, task, op, progress);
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
      const key = address(op);
      const session = await resolveSession(key);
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
      if (!session || session.id !== op.session) return Response.json({ kind: "lost" });
      const events = await Array.fromAsync(
        session.stream({ follow: false, signal: request.signal }),
      );
      const view = foldEvents(emptySessionView(), events);
      if (op.action === "amend") return amend(session, view, op);
      if (op.action === "respond") return respond(session, view, op);
      return inspect(session, view, op, events);
    }),
  ],
});
