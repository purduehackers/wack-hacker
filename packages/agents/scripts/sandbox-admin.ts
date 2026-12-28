#!/usr/bin/env node
/**
 * @fileoverview Inspect the Discord bot's sandboxes and clean up obsolete generations.
 * Redis identifies the active sandbox. Recheck its generation and the supervisor lock before each deletion.
 */

import {
  BOT_SUPERVISOR_MUTEX_KEY,
  readActiveBotGeneration,
  type ActiveBotGeneration,
  type BotSupervisorCoordinationFailed,
  type InvalidBotActiveGeneration,
} from "@repo/shared/bot/generation";
import { messageOf } from "@repo/shared/errors";
import { closeRedis, getRedis, type RedisClient } from "@repo/shared/redis";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

import { isManaged, LIST_FILTER_TAG, withinFence } from "../agent/lib/bot/ownership.ts";

const environment = z.object({
  REDIS_URL: z.url({ protocol: /^rediss?$/u }),
  VERCEL_TOKEN: z.string().min(1),
  VERCEL_TEAM_ID: z.string().min(1),
  VERCEL_PROJECT_ID: z.string().min(1),
});

type Command =
  | { action: "list" }
  | { action: "cleanup"; apply: boolean }
  | { action: "stop-active"; confirm: string };

class SandboxAdminFailed extends TaggedError("SandboxAdminFailed")<{ message: string }> {}

type AdminResult = Result<
  void,
  SandboxAdminFailed | BotSupervisorCoordinationFailed | InvalidBotActiveGeneration
>;

function failure(message: string) {
  return Result.err(new SandboxAdminFailed({ message }));
}

function parseCommand(args: readonly string[]): Command {
  const [action, first, second, third] = args;
  if (action === "list" && args.length === 1) return { action };
  if (action === "cleanup" && (args.length === 1 || (args.length === 2 && first === "--apply"))) {
    return { action, apply: first === "--apply" };
  }
  if (action === "stop-active" && args.length === 4) {
    if (first === "--confirm" && second && third === "--apply") return { action, confirm: second };
    if (first === "--apply" && second === "--confirm" && third) return { action, confirm: third };
  }
  console.error(`usage, from packages/agents:
  bun run sandbox list
  bun run sandbox cleanup [--apply]
  bun run sandbox stop-active --confirm <exact-name> --apply`);
  process.exit(2);
}

interface Credentials {
  token: string;
  teamId: string;
  projectId: string;
}

type SandboxSdk = typeof import("@vercel/sandbox").Sandbox;

async function managedSandboxes(Sandbox: SandboxSdk, auth: Credentials) {
  const paginator = await Sandbox.list({ tags: { ...LIST_FILTER_TAG }, ...auth });
  const entries = [];
  for await (const entry of paginator) {
    if (isManaged(entry.tags)) {
      entries.push({
        name: entry.name,
        status: entry.status,
        generation: entry.tags?.["generation"],
      });
    }
  }
  return entries;
}

async function remove(
  Sandbox: SandboxSdk,
  auth: Credentials,
  redis: RedisClient,
  expected: ActiveBotGeneration,
  target: { name: string; generation: string | undefined },
): Promise<AdminResult> {
  const sandbox = await Sandbox.get({ name: target.name, resume: false, ...auth });
  if (
    !isManaged(sandbox.tags) ||
    !target.generation ||
    sandbox.tags?.["generation"] !== target.generation
  )
    return failure(
      `Ownership or generation changed for ${target.name}. Check the sandbox list again.`,
    );

  const [mutex, record] = await Promise.all([
    redis.get(BOT_SUPERVISOR_MUTEX_KEY),
    readActiveBotGeneration(redis),
  ]);
  if (mutex !== undefined && mutex !== null)
    return failure("The supervisor owns the mutex. Retry after it exits.");
  if (Result.isError(record)) return Result.err(record.error);
  const active = record.value;
  if (active?.generation !== expected.generation || active.sandboxName !== expected.sandboxName)
    return failure("The active generation changed. Check the sandbox list again.");

  // SDK v5 waits for the session to stop and releases the drives on delete.
  await sandbox.delete();
  return Result.ok(undefined);
}

async function run(command: Command, Sandbox: SandboxSdk): Promise<AdminResult> {
  const parsed = environment.safeParse(process.env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join("."));
    return failure(`Missing or invalid configuration: ${fields.join(", ")}`);
  }
  const { REDIS_URL, VERCEL_TOKEN, VERCEL_TEAM_ID, VERCEL_PROJECT_ID } = parsed.data;
  const redis = getRedis({ url: REDIS_URL });
  const auth = { token: VERCEL_TOKEN, teamId: VERCEL_TEAM_ID, projectId: VERCEL_PROJECT_ID };
  const record = await readActiveBotGeneration(redis);
  if (Result.isError(record)) return Result.err(record.error);
  const active = record.value;

  if (command.action === "list") {
    const entries = await managedSandboxes(Sandbox, auth);
    const sandboxes = entries.map((entry) => ({
      ...entry,
      active: entry.name === active?.sandboxName,
    }));
    console.info(JSON.stringify({ active, sandboxes }, undefined, 2));
    return Result.ok(undefined);
  }
  if (!active) return failure("No active generation. Cannot determine which sandboxes to delete.");
  if (command.action === "stop-active") {
    if (command.confirm !== active.sandboxName)
      return failure(`Disable supervision and pass --confirm ${active.sandboxName} --apply.`);
    const stopped = await remove(Sandbox, auth, redis, active, {
      name: active.sandboxName,
      generation: String(active.generation),
    });
    if (Result.isError(stopped)) return stopped;
    console.info(
      JSON.stringify({
        stopped: active.sandboxName,
        generation: active.generation,
        activeRecordPreserved: true,
      }),
    );
    return Result.ok(undefined);
  }

  const entries = await managedSandboxes(Sandbox, auth);
  const candidates = entries.filter(
    ({ name, generation }) =>
      name !== active.sandboxName && withinFence(generation, active.generation),
  );
  console.info(JSON.stringify({ apply: command.apply, active, candidates }));
  if (command.apply) {
    for (const orphan of candidates) {
      const removed = await remove(Sandbox, auth, redis, active, orphan);
      if (Result.isError(removed)) return removed;
      console.info(JSON.stringify({ deleted: orphan.name }));
    }
  }
  return Result.ok(undefined);
}

const command = parseCommand(process.argv.slice(2));
const outcome = Result.flatten(
  await Result.tryPromise({
    try: async () => {
      const { Sandbox } = await import("@vercel/sandbox");
      return run(command, Sandbox).finally(closeRedis);
    },
    catch: (cause) => new SandboxAdminFailed({ message: messageOf(cause) }),
  }),
);
if (Result.isError(outcome)) {
  console.error(outcome.error.message);
  process.exitCode = 1;
}
