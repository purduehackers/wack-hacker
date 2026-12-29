#!/usr/bin/env bun

/** @fileoverview Check the delivery and render machines against Redis at every step and crash boundary. */

import { panic, Result } from "better-result";
import { z } from "zod";

import { decodeStored } from "../src/conversations/io.ts";
import {
  allowsDelivery,
  allowsRender,
  DeliveryPhase,
  RenderPhase,
} from "../src/conversations/machines/index.ts";
import type {
  DeliveryContext,
  DeliveryEvent,
  RenderContext,
  RenderEvent,
} from "../src/conversations/machines/index.ts";
import { StoredPhase } from "../src/conversations/records/delivery.ts";
import { DeliveryWriter } from "../src/conversations/writers/delivery.ts";
import { RenderWriter } from "../src/conversations/writers/render.ts";
import { messageOf } from "../src/errors.ts";
import type { DeliveryPayload, ParkedPayload, RenderIntent } from "../src/wire.ts";
import { createProbe, finish, probeMessage } from "./probe.ts";

/** Outside the range Discord mints, so it can never collide with real traffic. */
const KEY = "99999999999999901";
const MESSAGE_ID = "99999999999999900";
const SESSION_ID = "wrun_invariant_probe";

await using probe = createProbe(KEY);
const { redis, minted, scrub } = probe;
const writer = new DeliveryWriter(redis);
const renders = new RenderWriter(redis);

/** Read only the fields the invariants check. */
const activeRecordSchema = z.looseObject({
  phase: z.string(),
  turn: z.looseObject({ expiresAtMs: z.number() }).optional(),
});

const message = probeMessage(
  { continuationKey: KEY, messageId: MESSAGE_ID, userId: "99999999999999899" },
  "invariant probe",
);

function intentFor(
  dispatchId: string,
  revision: number,
  phase: RenderIntent["phase"],
): RenderIntent {
  return {
    dispatchId,
    continuationKey: KEY,
    messageId: MESSAGE_ID,
    sessionId: SESSION_ID,
    eveTurnId: "turn_1",
    revision,
    phase,
    text: "probe",
    activity: phase === "streaming" ? "working…" : "",
  };
}

function parkedFor(dispatchId: string): ParkedPayload {
  return {
    continuationKey: KEY,
    sessionId: SESSION_ID,
    messageId: MESSAGE_ID,
    dispatchId,
    eveTurnId: "turn_1",
  };
}

/** Every step after claim must use the dispatch ID from Redis. */
let claimed: DeliveryPayload | undefined;
function dispatchId(): string {
  if (claimed === undefined) panic("no claimed delivery");
  return claimed.dispatchId;
}

/** Compare each Lua transition with the state machines so changes to either cannot silently diverge. */
interface MachineState {
  delivery: DeliveryPhase;
  render: RenderPhase;
  deliveryContext: DeliveryContext;
  renderContext: RenderContext;
}

function freshMachine(): MachineState {
  return {
    delivery: DeliveryPhase.Queued,
    render: RenderPhase.Unclaimed,
    deliveryContext: { sessionId: "", renderSettled: false },
    renderContext: { desiredRevision: 0, appliedRevision: 0, terminal: false },
  };
}

let machine = freshMachine();

/** Widened deliberately: the question is whether Redis holds a phase it may not. */
const STORED_PHASES: ReadonlySet<string> = new Set(StoredPhase.options);

/** An older worker can consume the probe from a shared queue. */
const FOREIGN_WRITER = "     (a process running older code may be competing for the probe)";

/** Phases with no persisted form, so "no record" is the agreeing answer. */
const UNSTORED_PHASES: readonly DeliveryPhase[] = [
  DeliveryPhase.Queued,
  DeliveryPhase.Done,
  DeliveryPhase.Expired,
];

/** What one step does to the tables, if anything. */
interface MachineStep {
  readonly delivery?: DeliveryEvent["type"];
  readonly render?: readonly RenderEvent["type"][];
  readonly deliveryContext?: Partial<DeliveryContext>;
  readonly renderContext?: Partial<RenderContext>;
}

function advanceMachine(step: MachineStep): readonly string[] {
  const violations: string[] = [];
  // Guards need the context for this transition.
  machine.deliveryContext = { ...machine.deliveryContext, ...step.deliveryContext };
  machine.renderContext = { ...machine.renderContext, ...step.renderContext };
  if (step.delivery !== undefined) {
    const allowed = allowsDelivery(machine.delivery, machine.deliveryContext, {
      type: step.delivery,
    });
    if (allowed === undefined) {
      violations.push(
        `M1 Redis performed ${step.delivery}, which the machine refuses from ${machine.delivery}`,
      );
    } else {
      machine.delivery = allowed;
    }
  }
  for (const event of step.render ?? []) {
    const allowed = allowsRender(machine.render, machine.renderContext, { type: event });
    if (allowed === undefined) {
      violations.push(
        `M2 Redis performed render ${event}, which the machine refuses from ${machine.render}`,
      );
    } else {
      machine.render = allowed;
    }
  }
  return violations;
}

/** Do the tables and Redis agree about where this delivery is? */
async function compareMachine(
  active: z.output<typeof activeRecordSchema> | undefined,
): Promise<readonly string[]> {
  const violations: string[] = [];
  const stored = active?.phase;
  if (stored === undefined) {
    if (!UNSTORED_PHASES.includes(machine.delivery)) {
      violations.push(`M3 the machine says ${machine.delivery}, but Redis holds no record`);
      // I1 and I4 require global indexes, so other workers can see the probe.
      violations.push(FOREIGN_WRITER);
    }
  } else if (stored !== machine.delivery) {
    violations.push(`M3 the machine says ${machine.delivery}, Redis says ${stored}`);
  } else if (!STORED_PHASES.has(stored)) {
    violations.push(`M3 Redis persisted ${stored}, which has no persisted form`);
  }

  const dispatchId = claimed?.dispatchId;
  if (dispatchId !== undefined) {
    const outcome: unknown = await redis.get(`agent:render-outcome:${dispatchId}`);
    const recorded = outcome === "applied" || outcome === "discarded" ? outcome : undefined;
    const expected =
      machine.render === RenderPhase.Applied || machine.render === RenderPhase.Discarded
        ? machine.render
        : undefined;
    if (recorded !== expected) {
      violations.push(
        `M4 the render machine says ${expected ?? "no outcome"}, Redis says ${recorded ?? "no outcome"}`,
      );
    }
  }
  return violations;
}

/**
 * Five properties no single script owns, which is exactly why they break.
 *
 * Each one is a way a conversation stops making progress rather than a way a
 * request fails, so nothing upstream ever reports them.
 */
async function check(label: string): Promise<number> {
  const [raw, pending, ttl, parkedMarker, indexed] = await Promise.all([
    redis.get(`agent:active:${KEY}`),
    redis.llen(`pending:${KEY}`),
    redis.pttl(`agent:active:${KEY}`),
    redis.get(`agent:parked:${KEY}`),
    redis.sismember("agent:queues", `k:${KEY}`),
  ]);
  const parsed = decodeStored(activeRecordSchema, "active delivery record", raw);
  if (Result.isError(parsed)) panic(parsed.error.message, parsed.error);
  const active = parsed.value;
  const inIndex = indexed === 1;
  const violations: string[] = [...(await compareMachine(active))];
  if (pending > 0 && !inIndex)
    violations.push("I1 queued work is not in the index, so it never drains");
  if (active !== undefined && ttl === -1) violations.push("I2 the active record has no expiry");
  if (active !== undefined && active.turn === undefined) {
    violations.push("I3 the active record carries no lease for the sweep to read");
    // The current writer cannot produce this shape, so something else wrote it.
    violations.push(FOREIGN_WRITER);
  }
  if (active === undefined && pending === 0 && inIndex) violations.push("I4 index entry leaked");
  if (parkedMarker !== null && parkedMarker !== undefined && active === undefined) {
    violations.push("I5 parked marker with no record, so complete can never fence");
  }
  const mark = violations.length === 0 ? "ok  " : "FAIL";
  const phase = active?.phase ?? "-";
  console.info(
    `   ${mark} ${label.padEnd(32)} ttlMs=${String(ttl).padStart(9)} phase=${phase.padEnd(18)} pending=${pending} indexed=${inIndex}`,
  );
  for (const entry of violations) console.error(`        ${entry}`);
  return violations.length;
}

interface Step {
  readonly name: string;
  readonly run: () => Promise<void>;
  /** What the declared lifecycles do when this step succeeds. */
  readonly machine?: MachineStep;
}

const steps: readonly Step[] = [
  {
    name: "enqueue",
    run: async () => {
      await writer.enqueue(message);
    },
  },
  {
    name: "claim",
    run: async () => {
      const outcome = await writer.claim(KEY);
      if (Result.isError(outcome)) panic(`claim failed: ${outcome.error.message}`);
      if (outcome.value === undefined) panic("claim returned nothing");
      claimed = outcome.value.payload;
      minted.add(claimed.dispatchId);
    },
    machine: { delivery: "CLAIM" },
  },
  {
    name: "admission.start",
    run: async () => {
      const started = await writer.markLive(KEY, dispatchId(), MESSAGE_ID);
      if (started.status !== "start") panic(`mark-live returned ${started.status}`);
    },
    machine: { delivery: "MARK_LIVE" },
  },
  {
    name: "admission.confirm",
    run: async () => {
      if (!(await writer.confirmSession(KEY, dispatchId(), MESSAGE_ID, SESSION_ID))) {
        panic("confirm was rejected");
      }
    },
    machine: { delivery: "CONFIRM_SESSION", deliveryContext: { sessionId: SESSION_ID } },
  },
  {
    name: "publish(streaming)",
    run: async () => {
      const published = await renders.publish(intentFor(dispatchId(), 1, "streaming"));
      if (!published.accepted) panic("publish was rejected");
    },
    machine: { render: ["PUBLISH"], renderContext: { desiredRevision: 1, terminal: false } },
  },
  {
    name: "settleAndPark",
    run: async () => {
      const settled = await renders.settleAndPark(
        intentFor(dispatchId(), 2, "completed"),
        parkedFor(dispatchId()),
      );
      if (settled === undefined) panic("settle was rejected");
    },
    machine: {
      delivery: "PARK",
      render: ["PUBLISH"],
      renderContext: { desiredRevision: 2, terminal: true },
    },
  },
  {
    // The bot normally records the paint before completion.
    name: "bot records the paint",
    run: async () => {
      await redis.set(`agent:render-outcome:${dispatchId()}`, "applied");
    },
    machine: {
      render: ["CLAIM", "SETTLE"],
      renderContext: { appliedRevision: 2 },
      deliveryContext: { renderSettled: true },
    },
  },
  {
    name: "complete",
    run: async () => {
      const status = await writer.complete(parkedFor(dispatchId()));
      if (status !== "completed") panic(`complete returned ${status}`);
    },
    machine: { delivery: "COMPLETE" },
  },
];

let failures = 0;

function fail(...lines: readonly string[]): void {
  for (const line of lines) console.error(`        ${line}`);
  failures += lines.length;
}

/** Crash injection checks the resulting state even if the operation fails. */
type OnThrow = "announce" | "expected";

async function runStep(step: Step, onThrow: OnThrow): Promise<void> {
  const [outcome] = await Promise.allSettled([step.run()]);
  if (outcome.status === "rejected") {
    if (onThrow === "announce") fail(`${step.name} threw: ${messageOf(outcome.reason)}`);
    return;
  }
  fail(...advanceMachine(step.machine ?? {}));
}

async function restart(): Promise<void> {
  await scrub();
  claimed = undefined;
  machine = freshMachine();
}

console.info("happy path — invariants after every transition\n");
await restart();
for (const step of steps) {
  await runStep(step, "announce");
  failures += await check(step.name);
}

console.info("\ncrash injection — stop after step N, then ask whether the state is bounded\n");
for (let cut = 1; cut < steps.length; cut += 1) {
  await restart();
  for (const step of steps.slice(0, cut)) await runStep(step, "expected");

  // Boundedness is I2 and I3 inside `check`, which runs on the line above: a
  // record with no expiry, or with no lease for the sweep to read, is already a
  // reported violation. A second test for both at once could only ever fire when
  // those two had, so it asserted nothing.
  failures += await check(`crash after ${steps[cut - 1]?.name ?? "?"}`);
}

finish(failures, "all invariants hold across every path");
