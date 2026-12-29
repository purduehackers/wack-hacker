/** @fileoverview The Discord writer can claim a scheduled minute once, even across two releases. */

import { Result } from "better-result";
import { Cron } from "croner";
import type { Client } from "discord.js";

import { communityTick, type CommunityTick } from "../clock.ts";
import type { Ledger } from "../coordination.ts";
import type { KnownError } from "../core/errors.ts";
import { minuteId, TIME_ZONE } from "../utils/dates.ts";

type Renew = () => Promise<boolean>;

export interface Schedule {
  readonly name: string;
  readonly cron: string;
  readonly run: (context: {
    client: Client<true>;
    renew: Renew;
  }) => Promise<Result<void, KnownError>>;
}

interface Dispatch {
  ledger: Ledger;
  job: Pick<Schedule, "name" | "cron"> & {
    execute: (renew: Renew) => Promise<Result<void, unknown>>;
  };
  tick: CommunityTick;
  current: () => Omit<CommunityTick, "at"> | undefined;
  enabled?: () => boolean;
  now: () => number;
}

const retention = 14 * 86_400;

/** A change to credentials or policy cannot authorize a second send for this local minute. */
export function slotKey(name: string, at: number) {
  return "community:schedule:" + name + ":" + minuteId(new Date(at));
}

function eligible({ current, tick, now, enabled }: Dispatch, grace = 0) {
  const scope = current();
  const age = now() - tick.at;
  return (
    (!enabled || enabled()) &&
    scope?.bot === tick.bot &&
    scope.revision === tick.revision &&
    communityTick.safeParse(tick).success &&
    age >= 0 &&
    age < 120_000 + grace
  );
}

function matches(job: Dispatch["job"], at: number) {
  const parsed = Result.try(() => new Cron(job.cron, { timezone: TIME_ZONE, paused: true }));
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
  // The Friday countdown starts at 23:58. Only that job can finish its midnight edit.
  const grace = job.name === "hack-night-countdown" ? 10_000 : 0;
  const renew = async () => (await ledger.renew()) && eligible(input, grace);
  const result = await Result.tryPromise(() => job.execute(renew));
  const state = Result.isOk(result) && Result.isOk(result.value) ? "confirmed" : "unknown";
  return (await ledger.cas(key, "claimed", state, retention)) ? state : "unknown";
}
