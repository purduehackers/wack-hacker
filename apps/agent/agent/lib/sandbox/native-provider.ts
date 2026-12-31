/** @fileoverview Connect on demand and pin a single session so SDK auto-resume cannot retry writes. */

import { Writable } from "node:stream";

import type { Sandbox } from "@vercel/sandbox";
import { Result } from "better-result";

import { maxBytes } from "../../../lib/artifacts.ts";
import { InvalidInput } from "./failure.ts";
import type { NativeProgram } from "./native-program.ts";

export interface NativeTarget {
  name: string;
  audience: string;
}

type BoundComputer = NativeTarget & { generation: string; create: boolean };

interface Session {
  routes: Sandbox["routes"];
  timeout: number;
  readFileToBuffer: ReturnType<Sandbox["currentSession"]>["readFileToBuffer"];
  writeFiles: ReturnType<Sandbox["currentSession"]>["writeFiles"];
  runCommand(
    spec: NativeProgram & {
      cmd: string;
      signal: AbortSignal;
      sudo: boolean;
      timeoutMs: number;
      stdout: Writable;
      stderr: Writable;
    },
  ): Promise<{ exitCode: number; stdout(): Promise<string>; stderr(): Promise<string> }>;
  stop(options: {
    signal: AbortSignal;
  }): Promise<{ session: { status: string }; snapshot?: { status: string } | undefined }>;
}

type Computer = Pick<
  Sandbox,
  | "name"
  | "persistent"
  | "networkPolicy"
  | "credentials"
  | "mounts"
  | "networkId"
  | "tags"
  | "currentSnapshotId"
  | "sourceSnapshotId"
  | "timeout"
> & {
  currentSession(): Session;
  update(
    params: { ports?: number[]; timeout?: number; networkPolicy?: "allow-all" },
    options: { signal: AbortSignal },
  ): Promise<unknown>;
};

interface Provider {
  get(options: Parameters<typeof Sandbox.get>[0]): Promise<Computer>;
  create(options: Parameters<typeof Sandbox.create>[0]): Promise<Computer>;
}

const sessionMs = 300_000;
const baseUrl = "https://api.vercel.com";

function unavailable() {
  return Result.err(
    new InvalidInput({
      subject: "native workspace",
      issues: ["Unavailable or unsafe configuration."],
    }),
  );
}

function matches(box: Computer, target?: BoundComputer) {
  return (
    !box.networkId &&
    !Object.keys(box.mounts ?? {}).length &&
    !Object.keys(box.credentials ?? {}).length &&
    box.persistent === Boolean(target) &&
    (!target ||
      (box.name === target.name &&
        box.tags?.audience === target.audience &&
        box.tags.generation === target.generation))
  );
}

/** Never replace the organizer computer after a lost snapshot or a policy mismatch. */
async function connect(provider: Provider, target: BoundComputer | undefined, signal: AbortSignal) {
  const options = {
    baseUrl,
    signal,
    networkPolicy: "allow-all" as const,
    ports: [],
    timeout: sessionMs,
    resources: { vcpus: 1 },
  };
  if (!target) return Result.ok(await provider.create({ ...options, persistent: false }));
  const { name, audience, generation } = target;
  if (!target.create) {
    const prior = await provider.get({ baseUrl, name, signal, resume: false });
    const snapshot = prior.currentSnapshotId;
    if (!snapshot || !matches(prior, target)) return unavailable();
    // A named computer keeps its original network policy across snapshots.
    if (prior.timeout !== sessionMs || prior.networkPolicy !== options.networkPolicy)
      await prior.update({ timeout: sessionMs, networkPolicy: options.networkPolicy }, { signal });
    const resumed = await provider.get({ baseUrl, name, signal, resume: true });
    if (!matches(resumed, target) || resumed.sourceSnapshotId !== snapshot) return unavailable();
    // A resumed session can acquire a fresh port even if creation requested none.
    // Remove it on the pinned computer before any bootstrap or untrusted command.
    if (resumed.currentSession().routes.length) {
      await resumed.update({ ports: [] }, { signal });
      if (
        !matches(resumed, target) ||
        resumed.sourceSnapshotId !== snapshot ||
        resumed.currentSession().routes.length
      )
        return unavailable();
    }
    return Result.ok(resumed);
  }
  const created = await provider.create({
    ...options,
    name,
    persistent: true,
    tags: { audience, generation },
    snapshotExpiration: 0,
    keepLastSnapshots: { count: 1 },
  });
  return matches(created, target) ? Result.ok(created) : unavailable();
}

const bootstrap = `set -eu
for d in /wack /wack/{projects,scripts,artifacts,scratch} "$1"; do test ! -L "$d"; done
install -d -m 0755 /wack
install -d -m 0700 -o ubuntu /wack/{projects,scripts,artifacts,scratch} "$1"`;

/** Keep the tail of each stream. Log volume never cancels a command. */
function output() {
  const capacity = 16 * 1024;
  let tail = Buffer.alloc(0);
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      tail = Buffer.concat([tail, chunk.subarray(-capacity)]).subarray(-capacity);
      done();
    },
  });
  return {
    stream,
    async text(read: () => Promise<string>) {
      return (tail.length ? tail : Buffer.from(await read()).subarray(-capacity)).toString();
    },
  };
}

async function execute(
  session: Session,
  program: NativeProgram,
  signal: AbortSignal,
  sudo: boolean,
) {
  const stdout = output();
  const stderr = output();
  const result = await session.runCommand({
    ...(program.cwd && { cwd: program.cwd }),
    args: program.args,
    cmd: "/bin/bash",
    sudo,
    timeoutMs: 240_000,
    signal,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  return {
    status: "completed",
    exitCode: result.exitCode,
    stdout: await stdout.text(() => result.stdout()),
    stderr: await stderr.text(() => result.stderr()),
  } as const;
}

/** The SDK runs only on the Eve service. No SDK initialization occurs during discovery. */
export async function openNative(
  target: BoundComputer | undefined,
  signal: AbortSignal,
  sdk?: Provider,
) {
  const connection = await Result.tryPromise(async () => {
    const provider = sdk ?? (await import("@vercel/sandbox")).Sandbox;
    return connect(provider, target, signal);
  });
  if (Result.isError(connection) || Result.isError(connection.value)) return unavailable();
  const box = connection.value.value;
  const session = box.currentSession();
  return Result.ok({
    async run(program: NativeProgram, authorize: () => Promise<boolean>) {
      if (!matches(box, target) || session.routes.length || session.timeout > sessionMs)
        return { status: "unavailable" } as const;
      if (target) {
        if (!program.cwd) return { status: "denied" } as const;
        const setup = await execute(
          session,
          { cwd: "/", args: ["-c", bootstrap, "wack", program.cwd] },
          signal,
          true,
        );
        if (setup.status !== "completed" || setup.exitCode !== 0)
          return { status: "unavailable" } as const;
        if (!(await authorize())) return { status: "denied" } as const;
      }
      if (program.input) await session.writeFiles([program.input], { signal });
      if (signal.aborted) return { status: "denied" } as const;
      const result = await execute(session, program, signal, false);
      if (!program.output || result.status !== "completed" || result.exitCode !== 0) return result;
      const bytes = await session.readFileToBuffer({ path: program.output }, { signal });
      if (!bytes?.length || bytes.length > maxBytes) return { status: "unavailable" } as const;
      return { ...result, bytes };
    },
    async stop() {
      const stopped = await session.stop({ signal: AbortSignal.timeout(15_000) });
      return (
        stopped.session.status === "stopped" && (!target || stopped.snapshot?.status === "created")
      );
    },
  });
}
