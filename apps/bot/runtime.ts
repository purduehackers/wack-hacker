/** @fileoverview Bind the standalone bot's Discord listeners and local schedule. */

import { openBadgeWorkshop } from "@wack/badges/access.ts";
import { database } from "@wack/io/database.ts";
import { redisClient } from "@wack/io/redis.ts";
import { Result } from "better-result";
import type { RedisClient } from "bun";
import { Events, type Client } from "discord.js";

import { minute, tickScope, type BotTick } from "./clock.ts";
import type { Ledger } from "./coordination.ts";
import { createDeduplicator } from "./framework/dedup.ts";
import { dispatch, dispatchBadge } from "./framework/dispatch.ts";
import { attachEventRouter } from "./framework/events.ts";
import { dispatchSchedule, type Schedule } from "./framework/schedules.ts";
import type { Tasks } from "./lifecycle.ts";
import { registry } from "./registry.ts";
import { welcomeMode, type Settings } from "./settings.ts";
import type { Reporter } from "./utils/result/observe.ts";
import { attachWelcome } from "./welcome/index.ts";
import { WelcomeStore } from "./welcome/store.ts";

const reporter: Reporter = {
  emit({ op, status }) {
    if (status !== "ok") console.warn("Bot handler failed", { op, status });
  },
  captureDefect(_error, { op }) {
    console.error("Bot handler exception", { op });
  },
};

/** Attach once after login. Discord resumes the same listeners after a reconnect. */
export function listen(
  client: Client<true>,
  config: Settings,
  ledger: Ledger,
  redis: RedisClient,
  tasks: Tasks,
) {
  const { badges, commands, events, schedules } = registry(
    client,
    config,
    redisClient(redis),
    reporter,
    () => ledger.renew(),
  );
  const mode = welcomeMode(config);
  const db = mode !== "off" && database();
  if (db) {
    const welcome = attachWelcome(
      client,
      ledger,
      tasks,
      new WelcomeStore(db, client.user.id),
      config,
    );
    if (welcome.event) events.push(welcome.event);
    schedules.push(...welcome.schedules);
  } else if (mode !== "off") console.warn("Welcome requires Turso");
  client.on(Events.InteractionCreate, (interaction) =>
    tasks.track(() =>
      interaction.isButton() && badges.enabled
        ? dispatchBadge(interaction, config, ledger, (button) =>
            openBadgeWorkshop(button, badges, () => ledger.renew()),
          )
        : dispatch(interaction, commands, config, ledger),
    ),
  );
  attachEventRouter(client, {
    handlers: events,
    reporter,
    dedup: createDeduplicator(ledger),
    config,
    tasks,
    ledger,
  });

  const scope = tickScope();
  const busy = new Set<string>();
  const enabled = () => !tasks.draining && client.user.id === scope?.bot;
  async function run(schedule: Schedule, tick: BotTick) {
    if (busy.has(schedule.name)) return;
    busy.add(schedule.name);
    const outcome = await Result.tryPromise(() =>
      dispatchSchedule({
        ledger,
        job: {
          ...schedule,
          execute: (renew) => schedule.run({ client, renew }),
        },
        tick,
        current: tickScope,
        enabled,
        now: Date.now,
      }),
    );
    busy.delete(schedule.name);
    if (Result.isError(outcome) || outcome.value === "unknown")
      console.warn("Bot schedule needs review", { name: schedule.name });
  }

  let previous = -1;
  return function tick() {
    const at = minute(Date.now());
    if (!scope || !enabled() || previous === at) return;
    previous = at;
    for (const schedule of schedules) void tasks.track(() => run(schedule, { ...scope, at }));
  };
}
