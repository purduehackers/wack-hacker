/** @fileoverview Deterministic commands, events and schedules share the gateway lease and shutdown. */
import { Result } from "better-result";
import type { RedisClient } from "bun";
import { Events, type Client } from "discord.js";

import {
  communityTick,
  minute,
  tickKey,
  tickScope,
  type CommunityTick,
} from "../../shared/community-tick.ts";
import type { GatewayDrain } from "../index.ts";
import type { Ledger } from "../ledger.ts";
import type { Settings } from "../settings.ts";
import { redisClient } from "./core/redis/client.ts";
import type { Reporter } from "./core/result/observe.ts";
import { createDeduplicator } from "./framework/dedup.ts";
import { dispatch } from "./framework/dispatch.ts";
import { attachEventRouter } from "./framework/events.ts";
import { dispatchSchedule, type Schedule } from "./framework/schedules.ts";
import { registry } from "./registry.ts";

const reporter: Reporter = {
  emit({ op, status }) {
    if (status !== "ok") console.warn("Community handler failed", { op, status });
  },
  captureDefect(_error, { op }) {
    console.error("Community handler exception", { op });
  },
};

/** Validate every field including the namespace before passing a tick to a handler. */
export async function hasTick(redis: RedisClient, expected: CommunityTick) {
  const incoming = await Result.tryPromise(() => redis.get(tickKey(expected)));
  if (Result.isError(incoming) || !incoming.value) return false;
  const raw = incoming.value;
  const decoded = Result.try((): unknown => JSON.parse(raw));
  if (Result.isError(decoded)) return false;
  const value = communityTick.safeParse(decoded.value).data;
  return (
    value?.bot === expected.bot && value.at === expected.at && value.revision === expected.revision
  );
}

/** The gateway owns Discord writes and drains detached jobs before it releases the lease. */
export class Community {
  readonly #client: Client<true>;
  readonly #config: Settings;
  readonly #ledger: Ledger;
  readonly #redis: RedisClient;
  readonly #tasks: GatewayDrain;
  readonly #registry: ReturnType<typeof registry>;
  readonly #scope = tickScope();
  readonly #busy = new Set<string>();
  readonly #seen = new Set<number>();
  #listening = false;

  constructor(
    client: Client<true>,
    config: Settings,
    ledger: Ledger,
    redis: RedisClient,
    tasks: GatewayDrain,
  ) {
    this.#client = client;
    this.#config = config;
    this.#ledger = ledger;
    this.#redis = redis;
    this.#tasks = tasks;
    this.#registry = registry(client, config, redisClient(redis), reporter, () => ledger.renew());
  }

  /** Register only once, even if Discord restores the existing session. */
  listen() {
    if (this.#listening || this.#client.user.id !== this.#config.DISCORD_BOT_CLIENT_ID) return;
    this.#listening = true;
    const { commands, events } = this.#registry;
    this.#client.on(Events.InteractionCreate, (interaction) =>
      this.#tasks.track(() => dispatch(interaction, commands, this.#config, this.#ledger)),
    );
    attachEventRouter(this.#client, {
      handlers: events,
      reporter,
      dedup: createDeduplicator(this.#ledger),
      config: this.#config,
      tasks: this.#tasks,
      ledger: this.#ledger,
    });
  }

  #enabled() {
    return this.#listening && !this.#tasks.draining && this.#client.user.id === this.#scope?.bot;
  }

  async #run(schedule: Schedule, tick: CommunityTick) {
    if (this.#busy.has(schedule.name)) return;
    this.#busy.add(schedule.name);
    const outcome = await Result.tryPromise(() =>
      dispatchSchedule({
        ledger: this.#ledger,
        job: {
          name: schedule.name,
          cron: schedule.cron,
          execute: (renew) => schedule.run({ client: this.#client, renew }),
        },
        tick,
        current: tickScope,
        enabled: () => this.#enabled(),
        now: Date.now,
      }),
    );
    this.#busy.delete(schedule.name);
    if (Result.isError(outcome) || outcome.value === "unknown")
      console.warn("Community schedule needs review", { name: schedule.name });
  }

  /** Allow a delayed clock signal through one extra minute without blocking the gateway. */
  async tick() {
    const scope = this.#scope;
    if (!scope || !this.#enabled() || !this.#registry.schedules.length) return;
    const latest = minute(Date.now());
    for (const old of this.#seen) if (old < latest - 60_000) this.#seen.delete(old);
    for (const at of [latest - 60_000, latest]) {
      if (this.#seen.has(at)) continue;
      const tick = { ...scope, at };
      if (!(await hasTick(this.#redis, tick)) || this.#seen.has(at)) continue;
      this.#seen.add(at);
      for (const schedule of this.#registry.schedules)
        void this.#tasks.track(() => this.#run(schedule, tick));
    }
  }
}
