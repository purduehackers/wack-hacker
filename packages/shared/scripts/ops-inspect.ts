#!/usr/bin/env bun

/** @fileoverview Inspect Redis leases, queue indexes and scheduled tasks without changing them. */

import { createClient } from "@libsql/client";
import { json, z } from "zod";

import { BOT_ACTIVE_GENERATION_KEY, BOT_SUPERVISOR_MUTEX_KEY } from "../src/bot/generation.ts";
import {
  activeKey,
  AGENT_READY_SET_KEY,
  AGENT_RENDER_READY_SET_KEY,
  parkedKey,
  pendingKey,
  QUEUE_INDEX_KEY,
  queueMember,
  renderClaimKey,
  renderIntentKey,
  renderMember,
  renderOutcomeKey,
  renderProjectionKey,
  renderTargetKey,
  resetKey,
  resetPendingKey,
} from "../src/conversations/keys.ts";
import { redisEnv, tursoEnv } from "../src/env/scripts.ts";
import { jsonCodec, wireNull } from "../src/json.ts";
import { closeRedis, getRedis } from "../src/redis/client.ts";

/** Redis can return raw text or an object with fields specific to that key. */
const jsonText = jsonCodec(json());
const recordSchema = z.record(z.string(), json());

function usage(): never {
  console.error(`usage:
  bun packages/shared/scripts/ops-inspect.ts redis [--continuation <key>] [--dispatch <id>]
  bun packages/shared/scripts/ops-inspect.ts schedules`);
  process.exit(2);
}

/** Validate each argument before interpolating it into a Redis key. */
const optionsSchema = z.object({
  continuation: z
    .string()
    .max(256)
    .regex(/^[^\r\n]*$/u)
    .optional(),
  dispatch: z.stringFormat("dispatch-id", /^[A-Za-z0-9_-]{1,128}$/u).optional(),
});

/** Only include fields that the operator needs to diagnose a stuck lease. */
function summary(raw: unknown, fields: readonly string[]) {
  const text = z.string().safeParse(raw);
  if (text.success) {
    const decoded = jsonText.safeParse(text.data);
    if (!decoded.success) return { present: true, malformed: true };
    return pick(decoded.data, fields);
  }
  return pick(raw, fields);
}

function pick(value: unknown, fields: readonly string[]) {
  const record = recordSchema.safeParse(value);
  if (!record.success) return { present: value !== undefined && value !== wireNull };
  return Object.fromEntries(
    Object.entries(record.data).filter(([fieldName]) => fields.includes(fieldName)),
  );
}

interface ConversationReport {
  readonly key: string;
  readonly pendingDepth: number;
  readonly resetPendingDepth: number;
  readonly resetPresent: boolean;
  readonly readyMember: boolean;
  readonly active: ReturnType<typeof summary>;
  readonly parked: ReturnType<typeof summary>;
}

interface RenderReport {
  readonly dispatchId: string;
  readonly readyMember: boolean;
  readonly targetPresent: boolean;
  readonly intentPresent: boolean;
  readonly projectionPresent: boolean;
  readonly claimPresent: boolean;
  readonly claimTtlMs: number;
  readonly outcome: "applied" | "discarded" | undefined;
}

interface OpsReport {
  readonly at: string;
  readonly supervisor: {
    readonly active: ReturnType<typeof summary>;
    readonly mutexPresent: boolean;
    readonly mutexTtlMs: number;
  };
  readonly indexes: {
    readonly conversations: number;
    readonly ready: number;
    readonly renderReady: number;
  };
  conversation?: ConversationReport;
  render?: RenderReport;
}

function redisOptions(arguments_: readonly string[]) {
  const flags = new Map<string, string>();
  for (let index = 0; index < arguments_.length; index += 2) {
    const name = arguments_[index];
    const value = arguments_[index + 1];
    if (
      (name !== "--continuation" && name !== "--dispatch") ||
      value === undefined ||
      value.startsWith("--")
    )
      usage();
    if (!flags.has(name)) flags.set(name, value);
  }
  const options = optionsSchema.safeParse({
    continuation: flags.get("--continuation"),
    dispatch: flags.get("--dispatch"),
  });
  if (!options.success) {
    console.error(z.prettifyError(options.error));
    process.exit(1);
  }
  return options.data;
}

async function inspectRedis(arguments_: readonly string[]): Promise<void> {
  const { continuation, dispatch } = redisOptions(arguments_);
  const redis = getRedis(redisEnv());

  const [active, mutexExists, mutexTtlMs, conversationCount, ready, renderReady] =
    await Promise.all([
      redis.get(BOT_ACTIVE_GENERATION_KEY),
      redis.exists(BOT_SUPERVISOR_MUTEX_KEY),
      redis.pttl(BOT_SUPERVISOR_MUTEX_KEY),
      redis.scard(QUEUE_INDEX_KEY),
      redis.scard(AGENT_READY_SET_KEY),
      redis.scard(AGENT_RENDER_READY_SET_KEY),
    ]);
  const report: OpsReport = {
    at: new Date().toISOString(),
    supervisor: {
      active: summary(active, [
        "version",
        "generation",
        "sandboxName",
        "image",
        "healthUrl",
        "activatedAt",
        "expiresAt",
      ]),
      mutexPresent: mutexExists === 1,
      mutexTtlMs,
    },
    indexes: { conversations: conversationCount, ready, renderReady },
  };

  if (continuation !== undefined) {
    const [depth, activeRecord, parked, reset, resetPending, readyMember] = await Promise.all([
      redis.llen(pendingKey(continuation)),
      redis.get(activeKey(continuation)),
      redis.get(parkedKey(continuation)),
      redis.exists(resetKey(continuation)),
      redis.llen(resetPendingKey(continuation)),
      redis.sismember(AGENT_READY_SET_KEY, queueMember(continuation)),
    ]);
    report.conversation = {
      key: continuation,
      pendingDepth: depth,
      resetPendingDepth: resetPending,
      resetPresent: reset === 1,
      readyMember: readyMember === 1,
      // Show every lease and its expiry.
      active: summary(activeRecord, [
        "phase",
        "messageId",
        "dispatchId",
        "sessionId",
        "eveTurnId",
        "handoff",
        "turn",
        "ingress",
      ]),
      parked: summary(parked, ["messageId", "dispatchId", "sessionId", "eveTurnId"]),
    };
  }

  if (dispatch !== undefined) {
    const [readyMember, target, intent, projection, claim, claimTtlMs, outcome] = await Promise.all(
      [
        redis.sismember(AGENT_RENDER_READY_SET_KEY, renderMember(dispatch)),
        redis.exists(renderTargetKey(dispatch)),
        redis.exists(renderIntentKey(dispatch)),
        redis.exists(renderProjectionKey(dispatch)),
        redis.exists(renderClaimKey(dispatch)),
        redis.pttl(renderClaimKey(dispatch)),
        redis.get(renderOutcomeKey(dispatch)),
      ],
    );
    report.render = {
      dispatchId: dispatch,
      readyMember: readyMember === 1,
      targetPresent: target === 1,
      intentPresent: intent === 1,
      projectionPresent: projection === 1,
      claimPresent: claim === 1,
      claimTtlMs,
      outcome: outcome === "applied" || outcome === "discarded" ? outcome : undefined,
    };
  }

  console.info(JSON.stringify(report, undefined, 2));
}

async function inspectSchedules(): Promise<void> {
  const { url, authToken } = tursoEnv();
  const client = createClient(authToken === undefined ? { url } : { url, authToken });
  try {
    const result = await client.execute(`
      SELECT
        id,
        channel_id,
        description,
        action_type,
        schedule_type,
        status,
        next_run_at,
        available_at,
        lease_expires_at,
        attempt_count,
        last_error,
        last_dispatched_at,
        fire_count,
        updated_at
      FROM scheduled_tasks
      WHERE status IN ('active', 'failed')
      ORDER BY
        CASE status WHEN 'failed' THEN 0 ELSE 1 END,
        available_at ASC,
        id ASC
      LIMIT 100
    `);
    console.info(
      JSON.stringify(
        { at: new Date().toISOString(), count: result.rows.length, tasks: result.rows },
        undefined,
        2,
      ),
    );
  } finally {
    client.close();
  }
}

try {
  const [command, ...arguments_] = process.argv.slice(2);
  if (command === "redis") await inspectRedis(arguments_);
  else if (command === "schedules" && arguments_.length === 0) await inspectSchedules();
  else usage();
} finally {
  await closeRedis();
}
