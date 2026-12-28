/**
 * @fileoverview Inspect the emitted Eve manifest and exercise runtime-only dependencies
 * outside the repository, where source packages cannot hide a broken deployment.
 */
import { cp, lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { InvariantViolated, messageOf } from "@repo/shared/errors";
import { jsonCodec } from "@repo/shared/json";
import { Result } from "better-result";
import { z } from "zod";

const maximumBytes = 200 * 1024 * 1024;
const provider = "wack-durable-bash";
// Tool discovery can succeed while a workflow or one of its steps is missing from the worker.
const registrations = [
  "workflow//./agent/lib/sandbox/executeBash//executeBash",
  "workflow//./agent/lib/sandbox/executeWriteFile//executeWriteFile",
  "step//./agent/lib/sandbox/workflow-steps//resolveWorkspace",
  "step//./agent/lib/sandbox/workflow-steps//runWorkspaceCommand",
  "step//./agent/lib/sandbox/workflow-steps//replaceWorkspaceFile",
];
const report = jsonCodec(
  z.object({
    runtime: z.string().min(1),
    engines: z.tuple([z.literal("CPython/WASM"), z.literal("QuickJS")]),
  }),
);
const manifest = jsonCodec(
  jsonCodec(
    z.object({
      agentEntryData: z.object({
        hostMetadata: z.object({
          nodes: z.record(z.string(), z.object({ sandboxProviderName: z.string() })),
        }),
        nodeSlots: z.record(z.string(), z.object({ tools: z.record(z.string(), z.string()) })),
      }),
      sandboxPreparedArtifacts: z.object({
        entries: z.array(z.object({ nodeId: z.string(), providerName: z.string() })),
      }),
    }),
  ),
);

function invalid(detail: string) {
  return new InvariantViolated({ invariant: "self-contained Eve sandbox bundle", detail });
}

/** Decode the two JSON layers in Eve's bootstrap without evaluating the application. */
async function verifyAgents(chunks: string) {
  const source = await Bun.file(join(chunks, "compiled-artifacts-bootstrap.mjs")).text();
  const literal = /\bJSON\.parse\((".*")\);$/mu.exec(source)?.[1];
  const decoded = manifest.safeParse(literal);
  if (!decoded.success) return Result.err(invalid("Missing or malformed Eve bootstrap manifest"));
  const { agentEntryData, sandboxPreparedArtifacts } = decoded.data;
  const agents = new Set(["__root__"]);
  for await (const path of new Bun.Glob("subagents/*/agent.ts").scan(
    join(import.meta.dir, "../agent"),
  )) {
    agents.add(path.slice(0, -"/agent.ts".length));
  }
  const entries = new Map(
    sandboxPreparedArtifacts.entries.map(({ nodeId, providerName }) => [nodeId, providerName]),
  );
  if (
    agents.size !== entries.size ||
    agents.size !== sandboxPreparedArtifacts.entries.length ||
    agents.size !== Object.keys(agentEntryData.hostMetadata.nodes).length ||
    Object.keys(agentEntryData.nodeSlots).length !== agents.size
  )
    return Result.err(invalid("Agent count differs from the source tree"));
  for (const id of agents) {
    const tools = agentEntryData.nodeSlots[id]?.tools;
    if (
      !tools ||
      agentEntryData.hostMetadata.nodes[id]?.sandboxProviderName !== provider ||
      entries.get(id) !== provider
    )
      return Result.err(invalid(`${id} must use ${provider} at compilation and preparation`));
    if (["bash", "write_file", "edit_file"].some((name) => tools[name] !== `tools/${name}.ts`))
      return Result.err(invalid(`${id} lacks authored workspace tools`));
  }
  const worker = await Bun.file(join(chunks, "workflows.mjs")).text();
  for (const registration of registrations)
    if (!worker.includes(registration))
      return Result.err(invalid(`Missing workspace registration ${registration}`));
  return Result.ok(agents.size);
}

/** Require the authored code to import the package so its worker URLs remain package-relative. */
async function externalEngine(chunks: string) {
  const scanner = new Bun.Transpiler({ loader: "js" });
  for await (const name of new Bun.Glob("*.mjs").scan(chunks)) {
    const contents = await Bun.file(join(chunks, name)).text();
    if (scanner.scanImports(contents).some((entry) => entry.path === "just-bash")) return true;
  }
  return false;
}

/** Launch under the deployment runtime without inherited credentials or module lookup paths. */
async function probe(root: string, script: string) {
  const node = Bun.argv[2] ?? Bun.which("node");
  if (!node) return Result.err(invalid("Node 24 is required for the deployment probe"));
  const child = Bun.spawn(
    [node, "--permission", "--allow-worker", `--allow-fs-read=${root}`, script],
    {
      cwd: root,
      env: {},
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(45_000),
    },
  );
  const [code, output, detail] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) return Result.err(invalid(`Workspace engines failed (${code}): ${detail}`));
  const parsed = report.safeParse(output);
  if (!parsed.success) return Result.err(invalid("Missing workspace probe results"));
  return Result.ok(parsed.data);
}

const checked = await Result.tryPromise({
  try: async () => {
    const source = resolve(Bun.argv[3] ?? join(import.meta.dir, "../.output/server"));
    const temporary = await mkdtemp(join(tmpdir(), "wack-bash-bundle-"));
    try {
      const target = join(temporary, "server");
      await cp(await realpath(source), target, { recursive: true, verbatimSymlinks: true });
      const root = await realpath(target);
      // Follow internal links once. A link outside this copy would hide missing dependencies.
      const visited = new Set<string>();
      const pending = [root];
      let bytes = 0;
      for (const path of pending) {
        const actual = await realpath(path);
        if (actual !== root && !actual.startsWith(`${root}/`))
          return Result.err(invalid(`File escapes the server directory: ${path}`));
        if (visited.has(actual)) continue;
        visited.add(actual);
        const metadata = await lstat(actual);
        if (metadata.isDirectory()) {
          for (const item of await readdir(actual)) pending.push(join(actual, item));
        } else if (metadata.isFile()) bytes += metadata.size;
        else return Result.err(invalid(`Unexpected file type: ${actual}`));
        if (bytes > maximumBytes) return Result.err(invalid("Server exceeds 200 MiB"));
      }
      const chunks = join(root, "_chunks");
      const agents = await verifyAgents(chunks);
      if (Result.isError(agents)) return Result.err(agents.error);
      if (!(await externalEngine(chunks)))
        return Result.err(invalid("Expected an external just-bash import"));
      const script = join(root, `probe-${crypto.randomUUID()}.mts`);
      await cp(join(import.meta.dir, "lib/sandbox-artifact.ts"), script);
      const tested = await probe(root, script);
      if (Result.isError(tested)) return Result.err(tested.error);
      return Result.ok({
        provider,
        agents: agents.value,
        artifactBytes: bytes,
        ...tested.value,
      });
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  },
  catch: (cause) => invalid(messageOf(cause)),
});
const outcome = Result.flatten(checked);
if (Result.isError(outcome)) {
  console.error(outcome.error.message);
  process.exitCode = 1;
} else console.log(JSON.stringify(outcome.value));
