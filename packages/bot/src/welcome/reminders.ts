/** @fileoverview A single next-day invitation for engaged members who have yet to post. */

import { Transient } from "@repo/shared/errors";
import { discordSnowflake } from "@repo/shared/formats";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "better-result";
import { z } from "zod";

import type { Schedule } from "../framework/schedules.ts";
import { nextStep, reminderCard } from "./cards.ts";
import { readSession, type WelcomeDeps } from "./sessions.ts";
import type { advanceConversation } from "./turn.ts";

const queue = "welcome:pending-intros";
const day = 86_400_000;
const pending = z.strictObject({ user: discordSnowflake, session: z.uuid() });
type Pending = z.output<typeof pending>;
type Queue = Pick<RedisClient, "eval">;

/** A new turn moves the same entry out another day. Restarting a gateway retains the due time. */
export async function deferReminder(redis: Queue, entry: Pending, now: number) {
  await redis.eval(
    `redis.call("ZADD", KEYS[1], ARGV[1], ARGV[2])
     return redis.call("EXPIRE", KEYS[1], 604800)`,
    [queue],
    [now + day, JSON.stringify(entry)],
  );
}

/** Claim a bounded batch across overlapping gateways. Never send a backlog of old reminders. */
export async function dueReminders(redis: Queue, now: number) {
  const batch = await redis.eval(
    `redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[1])
     local due = redis.call("ZRANGEBYSCORE", KEYS[1], "-inf", ARGV[2], "LIMIT", 0, 25)
     if #due > 0 then redis.call("ZREM", KEYS[1], unpack(due)) end
     return due`,
    [queue],
    [now - day, now],
  );
  const entries = z.array(pending).safeParse(batch);
  if (!entries.success)
    return Result.err(
      new Transient({ operation: "welcome.reminders", detail: "invalid queue entries" }),
    );
  return Result.ok(entries.data);
}

/** Leave the original email controls usable when the member paused before choosing. */
export async function remind(
  deps: WelcomeDeps,
  entry: Pending,
  deliver: Parameters<typeof advanceConversation>[3],
) {
  const { user, session } = entry;
  const state = await readSession(deps.redis, user);
  if (!state || state.session !== session || state.social) return;
  const step = nextStep(state.choices, state);
  if (step !== "intro" && step !== "email") return;
  if (await deps.redis.get(`welcome:first:${session}`)) return;
  if (
    (await deps.redis.set(`welcome:reminder-claim:${session}`, "1", { nx: true, ex: 604_800 })) !==
    "OK"
  )
    return;
  const card = reminderCard(state.choices);
  const result = await deliver(state, card, "reminder");
  if (Result.isError(result)) return;
  await deps.agent.record({
    kind: "record",
    session,
    milestones: ["intro_reminded", "intro_invited"],
    turn: {
      id: crypto.randomUUID(),
      via: "activity",
      input: "reminder",
      output: card.content,
      choices: state.choices,
    },
  });
}

/** Croner uses Purdue local time. Queue each send behind any current DM from the same member. */
export function reminderSchedule(
  redis: Queue,
  dispatch: (entry: Pending) => Promise<void>,
): Schedule {
  return {
    name: "welcome-introductions",
    cron: "*/15 10-19 * * *",
    run: async () =>
      Result.flatten(
        await Result.tryPromise({
          try: async () => {
            const batch = await dueReminders(redis, Date.now());
            if (Result.isError(batch)) return Result.err(batch.error);
            await Promise.all(batch.value.map(dispatch));
            return Result.ok(undefined);
          },
          catch: () =>
            new Transient({
              operation: "welcome.reminders",
              detail: "unable to process reminder queue",
            }),
        }),
      ),
  };
}
