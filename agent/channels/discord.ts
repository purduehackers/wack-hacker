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
  reply,
  type SessionView,
  turns,
} from "eve/events";
import type { Session } from "eve/sessions";
import { z } from "zod";

import { guildId } from "../../shared/access.ts";
import { address, type Amendment, operation } from "../../shared/wire.ts";
import { project } from "../lib/progress.ts";
import { changes, updateKind } from "../lib/updates.ts";
import { prepareUploads } from "../lib/uploads.ts";

function authorized(request: Request) {
  const secret = process.env.AGENT_INGRESS_SECRET;
  if (!secret || secret.length < 32) return false;
  const token = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + secret);
  return token.length === expected.length && timingSafeEqual(token, expected);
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
      if (op.action === "start") {
        const uploads = await prepareUploads(op);
        const text = [op.text, uploads.text].filter(Boolean).join("\n\n");
        const origin = op.origin
          ? JSON.stringify({
              ...op.origin,
              speaker: op.owner,
              source: op.source,
              destination: op.thread,
            })
          : "";
        const accepted = await from(key).send([{ type: "text", text }, ...uploads.files], {
          idempotencyKey: op.source,
          metadata: { source: op.source, evidence: op.evidence ?? "", origin },
          auth: {
            authenticator: "discord",
            principalType: "user",
            principalId: op.owner,
            attributes: {
              guildId,
              organizer: String(op.organizer),
              channelId: op.parent,
              threadId: op.thread,
            },
          },
        });
        return Response.json({ kind: "pending", session: accepted.sessionId });
      }
      const session = await resolveSession(key);
      if (!session || session.id !== op.session) return Response.json({ kind: "lost" });
      const events = await Array.fromAsync(
        session.stream({ follow: false, signal: request.signal }),
      );
      const view = foldEvents(emptySessionView(), events);
      if (op.action === "amend") return amend(session, view, op);
      const task = turns(view).find((item) => item.metadata?.source === op.source);
      if (op.action === "stop" && (task?.turnId !== op.turn || task.status !== "running"))
        return Response.json({ kind: "rejected" });
      if (!task) return Response.json({ kind: "pending", session: session.id });
      const progress = project(view, task, changes(view, session.id, task.turnId));
      if (task.status === "running") {
        if (op.action === "stop") await session.cancel({ turnId: task.turnId });
        return Response.json({ kind: "pending", session: session.id, turn: task.turnId, progress });
      }
      if (task.outcome === "cancelled")
        return Response.json({ kind: "answer", text: "Stopped.", progress });
      if (task.outcome !== "completed") return Response.json({ kind: "lost" });
      const text = reply(view, task.turnId)
        .filter((p) => p.kind === "text" && p.phase === "reply" && !p.interrupted)
        .map((p) => z.string().safeParse(p.value).data ?? "")
        .join("");
      return text.trim()
        ? Response.json({ kind: "answer", text, progress })
        : Response.json({ kind: "lost" });
    }),
  ],
});
