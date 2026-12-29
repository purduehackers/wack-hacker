/** @fileoverview A tool call owns one reservation. Only that caller can inspect the result. */
import type { Client } from "@libsql/client";
import { Result } from "better-result";
import type { ToolContext } from "eve/tools";
import { z } from "zod";

import { recheckCapability, sessionCapability } from "../../../shared/access.ts";
import { database } from "../../../shared/database.ts";
import { channelPolicy, discordId } from "../../../shared/policy.ts";
import {
  approvedScripts,
  nativeProgram,
  nativeRequest,
  type NativeTask,
} from "./native-program.ts";
import { openNative, type NativeTarget } from "./native-provider.ts";
import { bindComputer, reserveNative, settleNative, type NativeOperation } from "./native-store.ts";
import { hash } from "./operation.ts";
import { WorkspaceStore } from "./store.ts";

type Caller = Pick<ToolContext, "session" | "toolName" | "callId" | "abortSignal">;
type Auth = Caller["session"]["auth"];

interface Services {
  db: Client;
  recheck: typeof recheckCapability;
  sdk?: Parameters<typeof openNative>[2];
}

const targetSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}[a-z0-9]$/u),
  audience: discordId,
});

/** A project with a narrower audience must never share the organizer filesystem. */
export function organizerComputer(auth: Auth) {
  const audience = process.env.WACK_ORGANIZER_SANDBOX_CHANNEL_ID;
  const allowed =
    audience &&
    audience === auth.current?.attributes.channelId &&
    channelPolicy(audience).environment === "organizer" &&
    sessionCapability(auth, "organization.read") &&
    sessionCapability(auth, "workspace.native");
  return targetSchema.safeParse({
    name: process.env.WACK_ORGANIZER_SANDBOX_NAME,
    audience: allowed && audience,
  }).data;
}

function permitted(task: NativeTask, auth: Auth, target?: NativeTarget) {
  if (!sessionCapability(auth, "workspace.native")) return false;
  if (task.kind === "run") return !target;
  const current = organizerComputer(auth);
  if (!target || current?.name !== target.name || current.audience !== target.audience)
    return false;
  if (task.kind === "list" || task.kind === "read") return true;
  return (
    sessionCapability(auth, "organization.draft") &&
    (task.kind !== "import" || sessionCapability(auth, "workspace.virtual"))
  );
}

interface Job {
  target: NativeTarget | undefined;
  task: NativeTask;
  operation: NativeOperation;
  script: string | undefined;
  authorize: () => Promise<boolean>;
  signal: AbortSignal;
}

const denied = { status: "denied" } as const;
const unknownOutcome = { status: "unknown" } as const;
const unavailable = { status: "unavailable" } as const;

async function execute(job: Job, session: string, services: Services) {
  const { db, sdk } = services;
  const { signal, operation, task, target } = job;
  const reservation = await reserveNative(db, operation);
  if (reservation.status !== "reserved") return reservation;

  const finish = async (result: Parameters<typeof settleNative>[2]) => {
    if (!(await settleNative(db, operation, result))) return unknownOutcome;
    return result;
  };
  const program = await nativeProgram(task, session, new WorkspaceStore(db), job.script);
  if (Result.isError(program) || signal.aborted) return finish(denied);
  const computer = target && (await bindComputer(db, operation, target));
  if (computer && Result.isError(computer)) return finish(unavailable);
  const opened = await openNative(computer?.value, signal, sdk);
  if (Result.isError(opened)) return finish(unavailable);
  const vm = opened.value;
  const ran = await Result.tryPromise(async () => {
    if (!(await job.authorize())) return denied;
    return vm.run(program.value, job.authorize);
  });
  const stopped = await Result.tryPromise(() => vm.stop());
  if (Result.isError(stopped) || !stopped.value) return unknownOutcome;
  if (Result.isError(ran)) return finish(unknownOutcome);
  if (!(await settleNative(db, operation, ran.value))) return unknownOutcome;
  if (ran.value.status === "completed" && !(await job.authorize())) return denied;
  return ran.value;
}

/** Recheck the caller after startup and again before releasing potentially restricted output. */
export async function runNative(
  input: z.output<typeof nativeRequest>,
  ctx: Caller,
  services: Services,
) {
  const { session, callId, toolName } = ctx;
  const { auth } = session;
  const task = nativeRequest.safeParse(input).data?.task;
  if (
    toolName !== "native" ||
    !callId ||
    !session.id ||
    !session.turn.id ||
    session.schedule ||
    session.parent ||
    !auth.current ||
    !task
  )
    return denied;
  const target = task.kind === "run" ? undefined : organizerComputer(auth);
  const script = task.kind === "script" ? approvedScripts()[task.script] : undefined;
  if (task.kind === "script" && !script) return denied;
  const signal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(45_000)]);
  const authorize = async () =>
    !signal.aborted &&
    permitted(task, auth, target) &&
    (await services.recheck(auth.current, "workspace.native")) &&
    !signal.aborted &&
    permitted(task, auth, target) &&
    (task.kind !== "script" || approvedScripts()[task.script] === script);
  if (!(await authorize())) return denied;
  const key = hash(JSON.stringify(["native-v1", session.id, session.turn.id, callId]));
  const fingerprint = hash(
    JSON.stringify([
      auth.current.principalId,
      auth.current.attributes.channelId,
      auth.current.attributes.threadId,
      target,
      task,
      script,
    ]),
  );
  const operation = {
    key,
    fingerprint,
    effect:
      task.kind === "script" || task.kind === "import"
        ? hash(JSON.stringify(["native-write-v1", target, task, script]))
        : key,
    workspace: target ? "organizer:" + target.name : "scratch:" + key,
  };
  const result = await Result.tryPromise(() =>
    execute(
      {
        task,
        operation,
        target,
        script,
        signal,
        authorize,
      },
      session.id,
      services,
    ),
  );
  return Result.isOk(result) ? result.value : unknownOutcome;
}

/** Missing storage disables native work without starting either kind of sandbox. */
export async function executeNative(input: z.output<typeof nativeRequest>, ctx: ToolContext) {
  const db = database();
  return db ? runNative(input, ctx, { db, recheck: recheckCapability }) : unavailable;
}
