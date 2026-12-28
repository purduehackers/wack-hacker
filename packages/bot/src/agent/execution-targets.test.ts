import { expect, test } from "bun:test";

import type { ExecutionBinding } from "@repo/shared/conversations";
import { Result } from "@repo/shared/result";

import {
  parseExecutionTargets,
  originHash,
  targetForBinding,
  type ExecutionTarget,
} from "./execution-targets.ts";

const legacy = {
  identity: {
    id: "dpl_legacy",
    projectId: "prj_old",
    runtime: "eve-0.31.3",
    sandbox: "vercel-sandbox-v1",
  },
  origin: "https://wack-legacy-123456abc-purdue-hackers.vercel.app",
  enabled: true,
  capabilities: ["session-affinity-v1"],
} satisfies ExecutionTarget;

const current = {
  identity: {
    id: "dpl_current",
    projectId: "prj_new",
    runtime: "eve-1.29.0",
    sandbox: "durable-bash-v2",
  },
  origin: "https://wack-current-987654abc-purdue-hackers.vercel.app",
  enabled: true,
  capabilities: ["session-affinity-v1"],
} satisfies ExecutionTarget;

const registry = {
  current: current.identity.id,
  legacy: legacy.identity.id,
  targets: [legacy, current],
};

function parse(targets: ExecutionTarget[]) {
  return parseExecutionTargets(JSON.stringify({ ...registry, targets }));
}

test("the registry canonicalizes origins and keeps local test servers distinct by port", () => {
  const normalized = parse([{ ...legacy, origin: legacy.origin.toUpperCase() + ":443/" }, current]);
  expect(normalized).toEqual(Result.ok(registry));
  expect(originHash(legacy.origin)).toBe(originHash(legacy.origin.toUpperCase() + ":443/"));
  const loopback = parse([
    { ...legacy, origin: "http://127.0.0.1:1234/" },
    { ...current, origin: "http://127.0.0.1:1235/" },
  ]);
  expect(Result.isOk(loopback)).toBe(true);
  expect(originHash("http://127.0.0.1:1234")).not.toBe(originHash("http://127.0.0.1:1235"));
});

test("only immutable HTTPS deployments can receive a protection bypass", () => {
  const protectionBypass = "test-access-token_ABC123+/=";
  const protectedTarget = { ...legacy, protectionBypass };
  expect(Result.isOk(parse([protectedTarget, current]))).toBe(true);
  for (const origin of ["http://localhost:3000", "https://127.0.0.1:3000", "http://[::1]"]) {
    const result = parse([{ ...protectedTarget, origin }, current]);
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) expect(result.error.message).not.toContain(protectionBypass);
  }
});

test("invalid protection credentials never appear in configuration diagnostics", () => {
  const secret = "private-test-value";
  for (const protectionBypass of [
    "",
    " ",
    " " + secret,
    secret + "\r\nX-Injected: value",
    secret + "\t",
    secret + "🔑",
    { [secret]: true },
  ]) {
    const targets = [legacy, { ...current, protectionBypass }];
    const parsed = parseExecutionTargets(JSON.stringify({ ...registry, targets }));
    expect(Result.isError(parsed)).toBe(true);
    if (Result.isError(parsed)) {
      expect(parsed.error.message).toContain("protectionBypass");
      expect(JSON.stringify(parsed.error)).not.toContain(secret);
    }
  }
  const truncated = parseExecutionTargets('{"protectionBypass":"' + secret);
  expect(Result.isError(truncated)).toBe(true);
  if (Result.isError(truncated)) expect(truncated.error.message).not.toContain(secret);
});

test("malformed input, missing selectors, duplicate IDs and equivalent origins fail closed", () => {
  expect(Result.isError(parseExecutionTargets("not json"))).toBe(true);
  expect(Result.isError(parseExecutionTargets(JSON.stringify({ ...registry, extra: true })))).toBe(
    true,
  );
  expect(Result.isError(parse([legacy]))).toBe(true);
  expect(Result.isError(parse([current]))).toBe(true);
  expect(Result.isError(parse([{ ...legacy, enabled: false }, current]))).toBe(true);
  expect(Result.isError(parse([legacy, { ...current, capabilities: [] }]))).toBe(true);
  expect(
    Result.isError(parse([legacy, current, { ...legacy, origin: "http://localhost:8080" }])),
  ).toBe(true);
  expect(Result.isError(parse([legacy, { ...current, origin: legacy.origin + ":443/" }]))).toBe(
    true,
  );
});

test("reject aliases, remote HTTP, credentials, paths, query strings and fragments", () => {
  for (const origin of [
    "https://wack-hacker.vercel.app",
    "https://wack-git-feature12-purdue-hackers.vercel.app",
    "https://other.example.org",
    "https://wack-123456abc-team.vercel.app.other.org",
    legacy.origin.replace("https:", "http:"),
    legacy.origin.replace("https://", "https://user:password@"),
    legacy.origin + ":8181",
    legacy.origin + "/../",
    legacy.origin + "/path",
    legacy.origin + "/#fragment",
    legacy.origin + "?redirect=elsewhere",
    "http://localhost.example.org",
    "http://127.0.0.1:99999",
  ])
    expect(Result.isError(parse([{ ...legacy, origin }, current]))).toBe(true);
});

test("rollback cannot move retained 0.31 workflows to another runtime's latest deployment", () => {
  const rollback = { ...registry, current: legacy.identity.id };
  expect(parseExecutionTargets(JSON.stringify(rollback))).toEqual(Result.ok(rollback));
  const retained = {
    ...legacy,
    identity: { ...legacy.identity, id: "retained", projectId: current.identity.projectId },
    origin: "https://wack-retained-333aaa333-purdue-hackers.vercel.app",
  };
  const mixed = parseExecutionTargets(
    JSON.stringify({ ...rollback, targets: [retained, current, legacy] }),
  );
  expect(Result.isError(mixed)).toBe(true);
  if (Result.isError(mixed)) expect(mixed.error.message).toContain("separate Workflow projects");
});

test("a single deployment can use session affinity without a separate Stop declaration", () => {
  const single = { current: current.identity.id, legacy: current.identity.id, targets: [current] };
  expect(parseExecutionTargets(JSON.stringify(single))).toEqual(Result.ok(single));
  const capabilities = ["session-affinity-v1", "exact-turn-cancel-v1"];
  for (const target of [legacy, current]) {
    const config = {
      ...registry,
      targets: registry.targets.map((item) => (item === target ? { ...item, capabilities } : item)),
    };
    expect(Result.isError(parseExecutionTargets(JSON.stringify(config)))).toBe(true);
  }
});

test("unsupported runtime or sandbox declarations fail before routing", () => {
  expect(
    Result.isError(
      parse([{ ...legacy, identity: { ...legacy.identity, sandbox: "durable-bash-v2" } }, current]),
    ),
  ).toBe(true);
  expect(
    Result.isError(
      parse([legacy, { ...current, identity: { ...current.identity, runtime: "eve-0.81.1" } }]),
    ),
  ).toBe(true);
  expect(
    Result.isError(
      parse([
        legacy,
        { ...current, identity: { ...current.identity, sandbox: "durable-bash-v1" } },
      ]),
    ),
  ).toBe(true);
  expect(
    Result.isOk(
      parse([
        legacy,
        { ...current, identity: { ...current.identity, sandbox: "vercel-sandbox-v1" } },
      ]),
    ),
  ).toBe(true);
});

test("an existing task never falls back to a moved, replaced or revoked owner", () => {
  const binding = {
    version: 1,
    generation: crypto.randomUUID(),
    identity: legacy.identity,
    originHash: originHash(legacy.origin),
  } satisfies ExecutionBinding;
  expect(targetForBinding(registry, binding)).toEqual(Result.ok(legacy));
  expect(Result.isError(targetForBinding({ ...registry, targets: [current] }, binding))).toBe(true);
  const revokedTargets: ExecutionTarget[] = [
    { ...legacy, enabled: false },
    { ...legacy, origin: current.origin },
    { ...legacy, identity: { ...legacy.identity, projectId: "other" } },
    { ...legacy, identity: { ...legacy.identity, runtime: "eve-1.29.0" } },
    { ...legacy, identity: { ...legacy.identity, sandbox: "durable-bash-v2" } },
    { ...legacy, capabilities: [] },
  ];
  for (const replacement of revokedTargets)
    expect(Result.isError(targetForBinding({ ...registry, targets: [replacement] }, binding))).toBe(
      true,
    );
});
