/** @fileoverview Replay the trigger model with the real occurrence guards and a local libSQL store. */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic } from "better-result";
import { ChannelType, Client, Collection, TextChannel } from "discord.js";

import { currentSignal } from "../../gateway/signals.ts";
import { guildId, organizerRole } from "../../shared/access.ts";
import type { ChannelPolicy } from "../../shared/policy.ts";
import { RoutineStore, type Claim } from "../../shared/routine-store.ts";
import {
  authorized,
  quietMs,
  triggered,
  triggerMatches,
  type Occurrence,
} from "../../shared/routines.ts";
import { paths } from "../../verification/trigger.ts";

const channel = {
  environment: "organizer",
  memory: "review",
  initiative: "assist",
  dailyBudget: 2,
  cooldownSeconds: 900,
  capabilities: [
    "public.read",
    "public.create",
    "organization.read",
    "organization.draft",
    "organization.write",
    "memory.propose",
    "memory.review",
  ],
} satisfies ChannelPolicy;
const plan = {
  revision: 1,
  routines: ["provider-event", "commitment-due", "reminder"],
  optOuts: [],
} satisfies NonNullable<Parameters<typeof triggered>[2]>;
const bot = "100000000000000001";
const destinationId = "100000000000000002";
const owner = "100000000000000003";
const peer = "100000000000000004";
const receipt = "100000000000000005";
const sourceId = "100000000000000006";
const now = 1_800_000_000_000;
const migration = await Bun.file(
  join(import.meta.dir, "../../migrations/0005_routines.sql"),
).text();
type Signal = Parameters<typeof triggered>[1];
type Step = ReturnType<typeof paths>[number][number];

function issue({ kind, anchored }: Step["state"]) {
  const signal: Signal = {
    destinationId,
    key: kind === "provider-event" ? "a".repeat(48) : "task:1",
    scheduledAt: now,
    ...(anchored && { sourceId }),
    ...(kind !== "provider-event" && { speakerId: owner }),
  };
  const job = triggered(kind, signal, plan, channel);
  if (!job) return panic("Expected an approved trigger");
  return { job, signal };
}

/** Replay each provider change against the coordinates pinned before the worker started. */
async function current(job: Occurrence, original: Signal, changed: Set<string>) {
  const next = { ...original };
  if (changed.has("destination")) next.destinationId = peer;
  if (changed.has("time")) next.scheduledAt += 60_000;
  if (changed.has("owner") || changed.has("speaker")) next.speakerId = peer;
  if (changed.has("listing")) next.key = "b".repeat(48);
  if (changed.has("commitment") || changed.has("reminder")) next.key = "task:2";
  const config = changed.has("policy") ? { ...plan, revision: 2 } : plan;
  const target = changed.has("kind") ? { ...job, routineId: "commitment-due" as const } : job;
  const permitted = authorized(target, config, channel);
  const pinned = triggerMatches(target, changed.has("missing") ? undefined : next);
  if (changed.has("kind")) expect(pinned).toBe(false);
  if (!permitted || !pinned) return false;
  if (job.routineId !== "provider-event") return true;
  return currentEvent(job, next, changed);
}

function history(job: Occurrence, changed: Set<string>) {
  const recent = new Collection<
    string,
    { id: string; content: string; createdTimestamp: number }
  >();
  if (job.sourceId && !changed.has("deleted")) {
    const question = {
      id: changed.has("question") ? peer : job.sourceId,
      guildId,
      channelId: destinationId,
      channel: { type: ChannelType.GuildText },
      author: { id: owner, bot: false },
      attachments: new Set(),
      mentions: { users: new Set(), roles: new Set() },
      content: "Is the Hack Night website listing the wrong room?",
      createdTimestamp: now - quietMs,
      editedTimestamp: changed.has("edited") ? now : undefined,
    };
    recent.set(question.id, question);
  }
  if (changed.has("response"))
    recent.set(receipt, {
      id: receipt,
      content: job.sourceId ? "got it" : "Fixed the Hack Night listing",
      createdTimestamp: now,
    });
  return recent;
}

async function currentEvent(job: Occurrence, next: Signal, changed: Set<string>) {
  const client = new Client({ intents: [] });
  await using _cleanup = { [Symbol.asyncDispose]: () => client.destroy() };
  const members = {
    fetch: async ({ user }: { user: string }) => ({
      id: user,
      user: { bot: false },
      roles: { cache: new Set(changed.has("role") ? [] : [organizerRole]) },
    }),
  };
  const room = Reflect.construct(TextChannel, [
    { client, members, id: guildId },
    { id: destinationId, type: ChannelType.GuildText },
    client,
  ]);
  if (!(room instanceof TextChannel)) return panic("Expected a text channel");
  Object.assign(room, { permissionsFor: () => ({ has: () => true }) });
  Object.assign(room.messages, { fetch: async () => history(job, changed) });
  const event = { ...job, optOuts: changed.has("optout") ? [owner] : [] };
  const evidence = await currentSignal(room, event, now, bot, async () => ({
    key: next.key,
    text: "Draft correction",
  }));
  return evidence.text === "Draft correction" && evidence.channel === job.destinationId;
}

async function replay(store: RoutineStore, claim: Claim, signal: Signal, step: Step) {
  const { action, state } = step;
  const valid = await current(claim, signal, state.changed);
  if (action === "Release" || action === "Submit" || action === "Prepare")
    expect(valid, action).toBe(true);
  if (action === "Withdraw" || action === "Skip") expect(valid, action).toBe(false);
  if (action === "Timeout") {
    await store.due(now + 60_001);
    expect(await store.claim(claim, now + 60_001)).toBeUndefined();
  } else if (action === "Acknowledge") {
    expect(await store.advance(claim, "completed", now, receipt)).toBe(true);
  } else if (action === "Investigate") {
    expect(await store.advance(claim, "investigating", now)).toBe(true);
  } else if (action === "Prepare" || action === "Skip") {
    expect(await store.advance(claim, valid ? "prepared" : "skipped", now)).toBe(true);
  } else if (action === "Submit" || action === "Withdraw") {
    expect(await store.advance(claim, valid ? "submitted" : "cancelled", now)).toBe(true);
  }
  expect((await store.read(claim.occurrenceId))?.phase).toBe(state.phase);
}

for (const trace of paths()) {
  const [initial, due, claimed, ...steps] = trace;
  if (!initial || !due || !claimed) panic("Expected a scheduled trigger and claim");
  const { kind, anchored } = initial.state;
  const name = anchored ? "calendar question" : kind;
  const label = steps.map((entry) => entry.action).join(" → ");
  test(name + " validates the source through " + label, async () => {
    const db = createClient({ url: "file::memory:" });
    using _cleanup = { [Symbol.dispose]: () => db.close() };
    await db.executeMultiple(migration);
    const { job, signal } = issue(initial.state);
    const store = new RoutineStore(db, bot);
    const phase = async () => (await store.read(job.occurrenceId))?.phase;
    expect(await store.schedule(job)).toBe(true);
    expect(await store.schedule(job)).toBe(false);
    expect(await store.due(now - 1)).toEqual([]);
    expect(await phase()).toBe(initial.state.phase);
    expect(await store.due(now)).toEqual([job]);
    expect(await phase()).toBe(due.state.phase);
    const claim = await store.claim(job, now);
    if (!claim) return panic("Expected one valid worker claim");
    expect(await phase()).toBe(claimed.state.phase);
    for (const step of steps) await replay(new RoutineStore(db, bot), claim, signal, step);
    expect(await store.due(now + 60_002)).toEqual([]);
  });
}
