/** @fileoverview The daemon admits one Discord message and polls for its committed answer. */
import { timingSafeEqual } from "node:crypto";

import { Result } from "better-result";
import { defineChannel, POST } from "eve/channels";
import { emptySessionView, foldEvents, reply, turns } from "eve/events";
import { z } from "zod";

import { guildId } from "../../shared/access.ts";
import { address, operation } from "../../shared/wire.ts";

function authorized(request: Request) {
  const secret = process.env.AGENT_INGRESS_SECRET;
  if (!secret || secret.length < 32) return false;
  const token = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + secret);
  return token.length === expected.length && timingSafeEqual(token, expected);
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
        const accepted = await from(key).send(op.text, {
          idempotencyKey: op.source,
          metadata: { source: op.source },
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
      let view = emptySessionView();
      for await (const event of session.stream({ follow: false, signal: request.signal })) {
        view = foldEvents(view, [event]);
      }
      const task = turns(view).find((item) => item.metadata?.source === op.source);
      if (!task) return Response.json({ kind: "pending", session: session.id });
      if (task.status === "running") {
        if (op.action === "stop" && task.turnId === op.turn)
          await session.cancel({ turnId: task.turnId });
        return Response.json({ kind: "pending", session: session.id, turn: task.turnId });
      }
      if (task.outcome === "cancelled") return Response.json({ kind: "answer", text: "Stopped." });
      if (task.outcome !== "completed") return Response.json({ kind: "lost" });
      const text = reply(view, task.turnId)
        .filter((p) => p.kind === "text" && p.phase === "reply" && !p.interrupted)
        .map((p) => z.string().safeParse(p.value).data ?? "")
        .join("");
      return text.trim()
        ? Response.json({ kind: "answer", text })
        : Response.json({ kind: "lost" });
    }),
  ],
});
