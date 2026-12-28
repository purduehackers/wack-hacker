/** @fileoverview Count down the final sixteen charges of the Lightning Time day in one Discord message. */

import { LightningTime } from "@purduehackers/time";
import { messageOf, Transient } from "@repo/shared/errors";
import { Result } from "better-result";
import type { Client } from "discord.js";

import type { Schedule } from "../framework/schedules.ts";
import { nextMidnight, wallClockDate } from "../utils/dates.ts";
import { hackNightChannel } from "./hack-night-channel.ts";

const lightning = new LightningTime();

/** 16 bolts × 16 zaps × 16 sparks = 4096 sparks in a day, so 21093.75 ms each. */
const SPARK_MS = 86_400_000 / (16 * 16 * 16);

/** Lightning Time reads local date fields. Use Indiana wall time even on UTC hosts. */
function lightningNow(at: Date): string {
  return lightning.convertToLightning(wallClockDate(at)).lightningString;
}

/** The Friday announcement already pinged the role. */
const UPCOMING_MESSAGE = "countdown is in two minutes!! ⚡⚡";

/** Render the charge for the intended arrival time, from `f~f~f|0` through midnight at `0~0~0|0`. */
function happeningMessage(at: Date): string {
  return `**countdown is happening!!** ⚡⚡\n\`${lightningNow(at)}\``;
}

/** A charge is a sixteenth of a spark: 1318.359375 ms. */
const CHARGE_MS = SPARK_MS / 16;

/** 16 charges tick during the final spark, then the day rolls over. */
const CHARGES_PER_SPARK = 16;

/** Count back from Indiana midnight so daylight saving changes cannot shift the countdown.
 * Round up each boundary so the first charge reads 23:59:38.907 instead of the previous spark. */
function countdownTicks(at: Date): readonly [Date, ...Date[]] {
  const midnight = nextMidnight(at);
  const sparkStart = midnight.getTime() - SPARK_MS;

  const ticks: [Date, ...Date[]] = [new Date(Math.ceil(sparkStart))];
  for (let charge = 1; charge < CHARGES_PER_SPARK; charge += 1) {
    ticks.push(new Date(Math.ceil(sparkStart + charge * CHARGE_MS)));
  }
  ticks.push(midnight);
  return ticks;
}

/** Cap the lead at a quarter charge to avoid premature edits on slow connections. */
const MAX_LEAD_MS = CHARGE_MS / 4;

/** Hold the median steady for all edits. A moving average caused uneven ticks after one slow response. */
function leadFrom(samplesMs: readonly number[]): number {
  const usable = samplesMs.filter((sample) => Number.isFinite(sample) && sample >= 0);
  if (usable.length === 0) return 0;

  const sorted = [...usable].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  return Math.min(median, MAX_LEAD_MS);
}

/** How many latency probes to take before the countdown starts. */
const LEAD_SAMPLES = 3;
const LEAD_SAMPLE_GAP_MS = 250;

/** How long before the first charge to start probing. Covers the probe run. */
const LEAD_WARMUP_MS = 2_000;

const now = () => new Date();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Probe just before the final spark. Discord closes idle connections during the wait after the heads-up. */
async function measureLead(rest: Pick<Client["rest"], "get">): Promise<number> {
  const samples: number[] = [];

  for (let probe = 0; probe < LEAD_SAMPLES; probe += 1) {
    const startedAt = now().getTime();
    const measured = await Result.tryPromise({
      try: () => rest.get("/users/@me"),
      catch: (cause) =>
        new Transient({ operation: "probe Discord latency", detail: messageOf(cause) }),
    });
    if (Result.isOk(measured)) samples.push(now().getTime() - startedAt);
    if (probe < LEAD_SAMPLES - 1) await sleep(LEAD_SAMPLE_GAP_MS);
  }

  return leadFrom(samples);
}

/** Post a heads-up two minutes before midnight and edit it on each charge. */
export function hackNightCountdown() {
  return {
    name: "hack-night-countdown",
    cron: "58 23 * * 5",
    run: async ({ client }) => {
      const fetched = await hackNightChannel(client);
      if (Result.isError(fetched)) return Result.err(fetched.error);
      const channel = fetched.value;
      return Result.tryPromise({
        try: async () => {
          const posted = await channel.send(UPCOMING_MESSAGE);

          const schedule = countdownTicks(now());
          const firstTick = schedule[0];
          const untilWarmup = firstTick.getTime() - LEAD_WARMUP_MS - now().getTime();
          if (untilWarmup > 0) await sleep(untilWarmup);

          const lead = await measureLead(client.rest);

          // Each tick has an absolute deadline so a slow edit cannot delay every later charge.
          for (const tick of schedule) {
            const waitMs = tick.getTime() - lead - now().getTime();
            if (waitMs > 0) await sleep(waitMs);

            // Keep ticking after a dropped edit so the message can still reach midnight.
            const edited = await Result.tryPromise({
              try: () => posted.edit(happeningMessage(tick)),
              catch: (cause) =>
                new Transient({ operation: "edit countdown", detail: messageOf(cause) }),
            });
            if (Result.isError(edited)) console.warn("countdown edit failed", edited.error);
          }
          return undefined;
        },
        catch: (cause) =>
          new Transient({
            operation: "post countdown",
            detail: messageOf(cause),
          }),
      });
    },
  } satisfies Schedule;
}
