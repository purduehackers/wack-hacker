/** @fileoverview Persist each boundary so daemon restarts resume the same work or final reply. */
import { Result } from "better-result";
import { z } from "zod";

import { operation, response, subject } from "../shared/wire.ts";
import type { Settings } from "./settings.ts";

const base = subject
  .omit({ thread: true, organizer: true })
  .extend({ channel: z.string(), at: z.int() });
export const work = z.discriminatedUnion("phase", [
  base.extend({ phase: z.literal("received") }),
  base.extend({
    phase: z.literal("ready"),
    thread: z.string(),
    organizer: z.boolean(),
    text: z.string(),
  }),
  base.extend({
    phase: z.literal("running"),
    thread: z.string(),
    organizer: z.boolean(),
    session: z.string(),
    turn: z.string().optional(),
  }),
  base.extend({
    phase: z.literal("paint"),
    thread: z.string(),
    organizer: z.boolean(),
    text: z.string(),
    attempt: z.int().optional(),
  }),
]);
export type Work = z.output<typeof work>;
export type Running = Extract<Work, { phase: "running" }>;

/** Reject unreadable rows without substituting an identity or sending a new request. */
export function decode(value: string) {
  const parsed = Result.try((): unknown => JSON.parse(value));
  return work.safeParse(Result.isOk(parsed) ? parsed.value : value);
}

/** Controls can target one request by its owner. Never select the last speaker in a channel. */
export function owned(records: Work[], thread: string, owner: string) {
  return records.filter(
    (item): item is Running =>
      item.phase === "running" && item.thread === thread && item.owner === owner,
  );
}

/** Read the admitted session after a restart. A stale stop cannot reach the next turn. */
export function command(
  job: Extract<Work, { phase: "ready" | "running" }>,
  stop = false,
): z.output<typeof operation> {
  const { source, parent, owner, thread, organizer } = job;
  const scope = { source, parent, owner, thread, organizer };
  if (job.phase === "ready") return { ...scope, action: "start", text: job.text };
  if (stop && job.turn) return { ...scope, action: "stop", session: job.session, turn: job.turn };
  return { ...scope, action: "read", session: job.session };
}

/** A binding always points at the agent from the daemon's own deployment. */
export async function contact(config: Settings, body: z.output<typeof operation>) {
  return Result.tryPromise(async () => {
    const endpoint = URL.parse("/discord", config.AGENT_URL);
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

/** Keep the owner and the destination immutable across polling and final delivery. */
export function advance(
  job: Extract<Work, { phase: "ready" | "running" }>,
  result: z.output<typeof response>,
): Work {
  const { source, parent, owner, channel, thread, organizer, at } = job;
  const target = { source, parent, owner, channel, thread, organizer, at };
  if (result.kind === "pending")
    return { ...target, phase: "running", session: result.session, turn: result.turn };
  const text =
    result.kind === "answer"
      ? result.text
      : "I couldn't recover the result. I won't repeat the request.";
  return { ...target, phase: "paint", text };
}
