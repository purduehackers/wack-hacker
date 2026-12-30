/** @fileoverview The Discord writer can claim a scheduled minute once, even across two releases. */

import { minuteId, TIME_ZONE } from "@wack/events/dates.ts";
import type { KnownError } from "@wack/io/errors.ts";
import { Result } from "better-result";
import { Cron } from "croner";
import type { Client } from "discord.js";

import { botTick, type BotTick } from "../clock.ts";
import type { Ledger } from "../coordination.ts";

type Renew = () => Promise<boolean>;

export interface Schedule {
  readonly name: string;
  readonly cron: string;
  readonly timezone?: string;
  readonly run: (context: {
    client: Client<true>;
    renew: Renew;
  }) => Promise<Result<void, KnownError>>;
}

interface Dispatch {
  ledger: Ledger;
  job: Pick<Schedule, "name" | "cron" | "timezone"> & {
    execute: (renew: Renew) => Promise<Result<void, unknown>>;
  };
  tick: BotTick;
  current: () => Omit<BotTick, "at"> | undefined;
  enabled?: () => boolean;
  now: () => number;
}

const retention = 14 * 86_400;
const startWindow = 120_000;

// A forum scan reads each thread in sequence. Only an admitted scan gets the extra time.
const executionWindows = new Map([
  ["buffer-snapshots", 250_000],
  ["commit-overflow.reconcile", 30 * 60_000],
  ["commit-overflow.remind", 30 * 60_000],
  ["commit-overflow.catchup", 30 * 60_000],
  ["hack-night-countdown", startWindow + 10_000],
]);

/** A change to credentials or policy cannot authorize a second send for this local minute. */
export function slotKey(name: string, at: number) {
  return "community:schedule:" + name + ":" + minuteId(new Date(at));
}

function eligible({ current, tick, now, enabled }: Dispatch, windowMs = startWindow) {
  const scope = current();
  const age = now() - tick.at;
  return (
    (!enabled || enabled()) &&
    scope?.bot === tick.bot &&
    scope.revision === tick.revision &&
    botTick.safeParse(tick).success &&
    age >= 0 &&
    age < windowMs
  );
}

function matches(job: Dispatch["job"], at: number) {
  const parsed = Result.try(
    () => new Cron(job.cron, { timezone: job.timezone ?? TIME_ZONE, paused: true }),
  );
  return Result.isOk(parsed) && parsed.value.match(new Date(at));
}

/** A lost acknowledgement leaves a durable claim. Never retry a possible external effect. */
export async function dispatchSchedule(input: Dispatch) {
  const { ledger, tick, job } = input;
  if (!eligible(input) || !matches(job, tick.at)) return "skipped";
  const key = slotKey(job.name, tick.at);
  if (!(await ledger.cas(key, undefined, "claimed", retention))) return "skipped";
  if (!(await ledger.renew()) || !eligible(input)) {
    await ledger.cas(key, "claimed", "skipped", retention);
    return "skipped";
  }
  const windowMs = executionWindows.get(job.name);
  const renew = async () => (await ledger.renew()) && eligible(input, windowMs);
  const result = await Result.tryPromise(() => job.execute(renew));
  const state = Result.isOk(result) && Result.isOk(result.value) ? "confirmed" : "unknown";
  return (await ledger.cas(key, "claimed", state, retention)) ? state : "unknown";
}
