/** @fileoverview Interrupt the community timer before and after its Redis reservation. */
import { expect, test } from "bun:test";

import { panic, Result } from "better-result";

import { communityTick } from "../../community/clock.ts";
import { Ledger } from "../../community/coordination.ts";
import { dispatchSchedule, slotKey } from "../../community/framework/schedules.ts";
import { communityPaths } from "./community.ts";
import { fixture } from "./redis.ts";

const redisTest = test.skipIf(!process.env.REDIS_TEST_URL);
const bot = "100000000000000001";
const revision = "a".repeat(64);
const autumn = Date.parse("2026-11-01T05:30:00Z");
const repeated = Date.parse("2026-11-01T06:30:00Z");
const schedule = "photos";

class Writer extends Ledger {
  claimed: (() => Promise<void>) | undefined;

  override async cas(...args: Parameters<Ledger["cas"]>) {
    const accepted = await super.cas(...args);
    if (accepted && args[2] === "claimed") await this.claimed?.();
    return accepted;
  }
}

function input(reason: string) {
  const tick = { bot, revision, at: autumn + Number(reason === "alignment") };
  const now = () => {
    if (reason === "stale") return autumn + 120_000;
    if (reason === "future") return autumn - 1;
    return autumn + 119_999;
  };
  const scope =
    reason === "disabled"
      ? undefined
      : {
          bot: reason === "bot" ? "100000000000000002" : bot,
          revision: reason === "policy" ? "b".repeat(64) : revision,
        };
  const current = () => scope;
  return { tick, now, current };
}

type Path = ReturnType<typeof communityPaths>[number];

async function rehearse(path: Path) {
  await using box = fixture();
  const first = new Writer(box.redis, box.namespace);
  const second = new Writer(box.redis, box.namespace);
  expect(await first.acquire()).toBe(true);
  const reason = path[0]?.state.reason ?? panic("Missing initial state");
  const events = path.map((entry) => entry.action);
  const expected = path.at(-1)?.state ?? panic("Missing terminal state");
  const request = input(reason);
  const key = slotKey(schedule, request.tick.at);
  const actual: Path[number]["state"][] = [];
  let active = first;
  let calls = 0;
  let owner = 0;
  let policy = reason;
  const observe = async (phase: Path[number]["state"]["phase"]) => {
    const receipt = (await active.read(key)) ?? "none";
    actual.push({ phase, receipt, writer: active === first ? 1 : 2, owner, calls, reason: policy });
  };
  async function interrupt(phase: "tick" | "claimed" | "executing") {
    const next = events[actual.length];
    if (next === "Handoff") {
      await box.redis.expire("{" + box.namespace + "}:community:writer", 0);
      expect(await second.acquire()).toBe(true);
      active = second;
    } else if (next === "Change") {
      policy = "policy";
      request.current = input(policy).current;
    } else return;
    await observe(phase);
  }
  const claimed = async () => {
    owner = active === first ? 1 : 2;
    await observe("claimed");
    await interrupt("claimed");
  };
  first.claimed = claimed;
  second.claimed = claimed;
  const job = {
    name: schedule,
    cron: reason === "cron" ? "31 1 * * *" : "30 1 * * *",
    async execute() {
      calls++;
      await observe("executing");
      await interrupt("executing");
      if (expected.receipt === "unknown") AbortSignal.abort().throwIfAborted();
      return Result.ok();
    },
  };
  await observe("tick");
  await interrupt("tick");
  expect(communityTick.safeParse(request.tick).success).toBe(reason !== "alignment");
  const outcome = await dispatchSchedule({
    ...request,
    current: () => request.current(),
    ledger: active,
    job,
  });
  await observe(outcome);
  expect(actual).toEqual(path.map((entry) => entry.state));
  if (!owner) return;
  // Even a new deployment or a repeated local minute cannot reclaim this occurrence.
  for (const at of [autumn, repeated]) {
    const scope = { bot, revision: "c".repeat(64) };
    const retry = {
      ledger: active,
      job,
      tick: { ...scope, at },
      current: () => scope,
      now: () => at,
    };
    expect(slotKey(schedule, at)).toBe(key);
    expect(await dispatchSchedule(retry)).toBe("skipped");
    expect(await active.read(key)).toBe(expected.receipt);
    expect(calls).toBe(expected.calls);
  }
}

for (const path of communityPaths()) {
  const title = path.map((step) => step.action ?? step.state.reason).join(" ");
  redisTest("Community schedule " + title, async () => rehearse(path));
}
