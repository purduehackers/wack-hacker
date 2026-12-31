/** @fileoverview Resume only the live ask_question call belonging to the original requester. */

import { createHash } from "node:crypto";

import {
  activeTurn,
  foldEvents,
  openInteractions,
  position,
  type ReceivedEvent,
  type SessionView,
} from "eve/events";
import type { Session } from "eve/sessions";

import { discordAuth, recheckAudience } from "../../lib/access.ts";
import type { Upload } from "../../lib/attachments.ts";
import type { Question, QuestionAnswer } from "../../lib/wire.ts";
import { historySources } from "./alexandria.ts";
import { interactionExpiry } from "./interactions.ts";
import { answerMemory } from "./updates.ts";
import { followup } from "./uploads.ts";

/** The entry is rebuilt from Eve on every poll. Never interpret approval choices as questions. */
function current(
  session: Pick<Session, "id">,
  view: SessionView,
  events: readonly ReceivedEvent[],
) {
  const task = activeTurn(view);
  const source = task?.metadata?.source;
  if (!task || !source) return "closed" as const;
  const pending = openInteractions(view).filter((item) => item.turnId === task.turnId);
  const first = pending[0];
  if (
    !first ||
    first.answer ||
    first.request.kind !== "question" ||
    first.call?.name !== "ask_question" ||
    pending.some((item) => item.request.kind === "approval")
  )
    return "closed" as const;
  const { interactionId, turnId, request } = first;
  const id = createHash("sha256")
    .update(JSON.stringify([session.id, turnId, source, interactionId]))
    .digest("hex");
  return {
    id,
    interactionId,
    turnId,
    source,
    request,
    expiresAt: interactionExpiry(events, interactionId),
  };
}

/** Deadlines belong to the open event. Reading after a restart cannot extend them. */
export async function pendingQuestion(
  session: Pick<Session, "id" | "stream" | "cancel">,
  view: SessionView,
  events: readonly ReceivedEvent[],
  source?: string,
): Promise<Question | "closed"> {
  const item = current(session, view, events);
  if (item === "closed") return item;
  if (item.expiresAt <= Date.now()) {
    const tail = await Array.fromAsync(
      session.stream({ follow: false, startIndex: position(view) }),
    );
    const live = current(session, foldEvents(view, tail), events);
    if (live !== "closed" && live.id === item.id) await session.cancel({ turnId: item.turnId });
    return "closed";
  }
  if (item.source !== source) return "closed";
  const history = historySources(view, item.turnId);
  const memory = answerMemory(view);
  if (memory === "unverified" || (history && !history.length)) return "closed";
  const choices = item.request.options?.map((option, i) => {
    const text = [option.label, option.description].filter(Boolean).join(" — ");
    return String(i + 1) + ". " + text.slice(0, 320);
  });
  const suffix = choices?.length ? "\n" + choices.join("\n") : "";
  const instruction = "\nReply to this message by <t:" + Math.floor(item.expiresAt / 1000) + ":T>.";
  const available = 2000 - suffix.length - instruction.length;
  return {
    id: item.id,
    expiresAt: item.expiresAt,
    history,
    memory,
    text: item.request.prompt.slice(0, available) + suffix + instruction,
  };
}

/** A number can select a displayed option, while all other answers stay ordinary text. */
export async function answerQuestion(
  session: Pick<Session, "id" | "respond" | "cancel">,
  view: SessionView,
  op: QuestionAnswer & { files?: Upload[] | undefined },
  events: readonly ReceivedEvent[],
) {
  const item = current(session, view, events);
  const auth = discordAuth(op);
  if (
    item === "closed" ||
    op.session !== session.id ||
    op.actor !== op.owner ||
    op.source !== item.source ||
    op.turn !== item.turnId ||
    op.id !== item.id ||
    !(await recheckAudience(auth)) ||
    item.expiresAt <= Date.now()
  )
    return Response.json({ kind: "rejected" });
  if (op.cancel) await session.cancel({ turnId: item.turnId });
  else {
    const reply = await followup(op);
    if (reply.isErr()) return Response.json({ kind: "rejected", reason: "files" });
    const option = item.request.options?.find((_, i) => String(i + 1) === reply.value);
    const answer = option ? { optionId: option.id } : { text: reply.value };
    await session.respond([{ interactionId: item.interactionId, ...answer }], {
      auth,
      idempotencyKey: "question:" + item.id,
    });
  }
  return Response.json({ kind: "pending", session: session.id, turn: item.turnId });
}
