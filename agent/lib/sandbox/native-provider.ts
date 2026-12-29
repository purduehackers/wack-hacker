/** @fileoverview Connect on demand and pin a single session so SDK auto-resume cannot retry writes. */
import { Writable } from "node:stream";

import type { Sandbox } from "@vercel/sandbox";
import { Result } from "better-result";

import { maxBytes } from "../../../shared/artifacts.ts";
import { InvalidInput } from "./failure.ts";
import type { NativeProgram } from "./native-program.ts";

export interface NativeTarget {
  name: string;
  audience: string;
}

type BoundComputer = NativeTarget & { generation: string; create: boolean };

interface Session {
  networkPolicy?: Sandbox["networkPolicy"];
  routes: Sandbox["routes"];
  timeout: number;
  update: ReturnType<Sandbox["currentSession"]>["update"];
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
    params: { ports?: number[]; timeout?: number },
    options: { signal: AbortSignal },
  ): Promise<unknown>;
};

interface Provider {
  get(options: Parameters<typeof Sandbox.get>[0]): Promise<Computer>;
  create(options: Parameters<typeof Sandbox.create>[0]): Promise<Computer>;
}

const sessionMs = 60_000;
const sharedMs = 300_000;
const packages = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "nodejs.org",
  "bun.sh",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "codeload.github.com",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "archive.ubuntu.com",
  "security.ubuntu.com",
];
const baseUrl = "https://api.vercel.com";

function unavailable() {
  return Result.err(
    new InvalidInput({
      subject: "native workspace",
      issues: ["Unavailable or unsafe configuration."],
    }),
  );
}

function network(policy: Session["networkPolicy"], target?: BoundComputer) {
  if (policy === "deny-all") return true;
  return (
    !!target &&
    policy instanceof Object &&
    Array.isArray(policy.allow) &&
    policy.allow.every((host) => packages.includes(host)) &&
    !policy.subnets?.allow?.length
  );
}

function matches(box: Computer, target?: BoundComputer) {
  return (
    network(box.networkPolicy, target) &&
    !box.networkId &&
    !Object.keys(box.mounts ?? {}).length &&
    !Object.keys(box.credentials ?? {}).length &&
    (box.timeout === sessionMs || (target && box.timeout === sharedMs)) &&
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
    networkPolicy: "deny-all" as const,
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
    if (prior.timeout !== sharedMs) await prior.update({ timeout: sharedMs }, { signal });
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
    timeout: sharedMs,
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

async function execute(
  session: Session,
  program: NativeProgram,
  signal: AbortSignal,
  sudo: boolean,
) {
  const limit = new AbortController();
  let bytes = 0;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      if (bytes > 32_768) limit.abort();
      done();
    },
  });
  const result = await session.runCommand({
    ...(program.cwd && { cwd: program.cwd }),
    args: program.args,
    cmd: "/bin/bash",
    sudo,
    timeoutMs: program.work ? 240_000 : 20_000,
    signal: AbortSignal.any([signal, limit.signal]),
    stdout: sink,
    stderr: sink,
  });
  if (limit.signal.aborted) return { status: "unknown" } as const;
  const stdout = await result.stdout();
  const stderr = await result.stderr();
  if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 32_768)
    return { status: "unknown" } as const;
  return { status: "completed", exitCode: result.exitCode, stdout, stderr } as const;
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
      if (
        !matches(box, target) ||
        !network(session.networkPolicy, target) ||
        session.routes.length ||
        session.timeout > (target ? sharedMs : sessionMs)
      )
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
        if (program.work && session.networkPolicy === "deny-all")
          await session.update({ networkPolicy: { allow: packages } }, { signal });
        if (!(await authorize())) return { status: "denied" } as const;
        if (program.input) await session.writeFiles([program.input], { signal });
      }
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
