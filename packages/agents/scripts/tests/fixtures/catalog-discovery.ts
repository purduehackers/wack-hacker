/** @fileoverview Resolve the installed Eve definitions and route deferred calls without starting a model or provider. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";

import { UserRole } from "@repo/shared/discord";
import { wireNull } from "@repo/shared/json";
import { panic, Result } from "better-result";
import { emptySessionView } from "eve/events";
import type { DynamicContext } from "eve/tools";
import { z } from "zod";

import instructions from "../../../agent/instructions/integrations.ts";
import skills from "../../../agent/skills/integrations.ts";
import tools from "../../../agent/tools/integrations.ts";
import { ContextContainer } from "../../../node_modules/eve/dist/src/context/container.js";
import {
  dynamicEvaluate,
  isDynamicSentinel,
} from "../../../node_modules/eve/dist/src/dynamic/definition.js";
import {
  searchDirectoryCatalog,
  skillCandidate,
} from "../../../node_modules/eve/dist/src/execution/catalog/search.js";
import {
  buildStepCatalog,
  type Route,
} from "../../../node_modules/eve/dist/src/execution/catalog/step-catalog.js";
import { isBrandedToolEntry } from "../../../node_modules/eve/dist/src/shared/dynamic-sentinel.js";
import { isBrandedSkillEntry } from "../../../node_modules/eve/dist/src/shared/skill-definition.js";
import { subagentsRoot } from "../../lib/capability-registry.ts";
import { catalogPrincipal } from "../../lib/catalog-parity.ts";

// Eve ships this route as JavaScript without declarations.
const load = createRequire(import.meta.url);
const { dynamicCallRoute }: { dynamicCallRoute: () => Route } = load(
  "../../../node_modules/eve/dist/src/execution/catalog/catalog-tools.js",
);
const admin = catalogPrincipal(UserRole.Admin);
const parent = {
  callId: "delegate",
  sessionId: "root",
  rootSessionId: "root",
  turn: { id: "turn", sequence: 1 },
};

function context(role: UserRole | undefined, child = false): DynamicContext {
  const current = role === undefined ? wireNull : catalogPrincipal(role);
  const auth = { current, initiator: admin, steeredBy: [admin] };
  return {
    session: child ? { id: "child", parent, auth } : { id: "root", auth },
    view: emptySessionView(),
    channel: { kind: "channel:discord", metadata: {} },
    turn: wireNull,
    now: new Date(0),
    model: { id: "fixture" },
    messages: async () => [],
    memo: async () => panic("Discovery must see each caller's current role"),
    getSandbox: async () => panic("Discovery should not start a sandbox"),
  };
}

const toolSet = z.record(
  z.string(),
  z.looseObject({
    description: z.string(),
    inputSchema: z.instanceof(z.ZodType),
    deferred: z.boolean().optional(),
    availableInSubagents: z.boolean().optional(),
  }),
);
const skillSet = z.record(
  z.string(),
  z.looseObject({
    description: z.string(),
    content: z.string(),
    deferred: z.boolean().optional(),
  }),
);

async function resolve(path: string, ctx: DynamicContext) {
  const loaded = await Result.tryPromise(() => import(join(subagentsRoot, path)));
  if (Result.isError(loaded)) panic(`Cannot load ${path}`, loaded.error);
  const definition = loaded.value.default;
  assert.ok(isDynamicSentinel(definition), path);
  return await dynamicEvaluate(definition)(ctx);
}

/** Verify even the mapping between duplicate local tool names, without reading the root's provider list. */
async function specialistCatalog(role: UserRole | undefined) {
  const operations = new Map<string, z.ZodType>();
  const procedures = new Set<string>();
  const domains: string[] = [];
  for (const path of new Bun.Glob("*/agent.ts").scanSync({ cwd: subagentsRoot })) {
    if (!(await resolve(path, context(role)))) continue;
    const provider = path.slice(0, -"/agent.ts".length);
    domains.push(provider);
    const delegated = context(role, true);
    const local = toolSet.safeParse(await resolve(join(provider, "tools/catalog.ts"), delegated));
    const docs = skillSet.safeParse(await resolve(join(provider, "skills/catalog.ts"), delegated));
    assert.ok(local.success && docs.success, provider);
    for (const [name, spec] of Object.entries(local.data)) {
      operations.set(`${provider}__${name}`, spec.inputSchema);
    }
    procedures.add(`${provider}__overview`);
    for (const name of Object.keys(docs.data)) procedures.add(`${provider}__${name}`);
  }
  return { operations, procedures, domains };
}

async function discover(ctx: DynamicContext) {
  const rawTools = await dynamicEvaluate(tools)(ctx);
  const rawSkills = await dynamicEvaluate(skills)(ctx);
  const prompt = await dynamicEvaluate(instructions)(ctx);
  assert.ok(rawTools && Object.values(rawTools).every(isBrandedToolEntry));
  assert.ok(rawSkills && Object.values(rawSkills).every(isBrandedSkillEntry));
  const operations = toolSet.safeParse(rawTools);
  const procedures = skillSet.safeParse(rawSkills);
  assert.ok(operations.success && procedures.success);
  const entries = new Map(
    Object.entries(operations.data).map(([name, spec]) => {
      assert.equal(spec.availableInSubagents, false, name);
      assert.equal(spec.deferred, true, name);
      const { description, inputSchema, availableInSubagents, deferred } = spec;
      return [
        name,
        { definition: { description, inputSchema, availableInSubagents, deferred, name } },
      ] as const;
    }),
  );
  const active = new Map(
    Object.entries(procedures.data).map(([name, spec]) => {
      assert.equal(spec.deferred, true, name);
      return [
        name,
        { name, deferred: spec.deferred, markdown: spec.content, description: spec.description },
      ] as const;
    }),
  );
  const catalog = buildStepCatalog({
    table: { entries, skills: active, connections: [] },
    ctx: new ContextContainer(),
    endsTurn: false,
    session: {},
  });
  assert.equal(catalog.advertised.size, 0);
  const route = dynamicCallRoute();
  const target = (name: string) =>
    route.target(
      { name, input: {} },
      {
        catalog,
        callable: catalog.callable,
        advertisedNames: new Set(catalog.advertised.keys()),
      },
    );
  const search = async (query: string) =>
    (
      await searchDirectoryCatalog({
        directory: catalog.directory,
        extraCollectors: [() => ({ candidates: Array.from(active.values(), skillCandidate) })],
        input: { query },
      })
    ).results;
  return { catalog, prompt, search, target };
}

for (const role of [
  UserRole.Admin,
  UserRole.Organizer,
  UserRole.Public,
  undefined,
  "delegated",
] as const) {
  const delegated = role === "delegated";
  const { catalog, prompt, search, target } = await discover(
    delegated ? context(UserRole.Admin, true) : context(role),
  );
  const expected = await specialistCatalog(delegated ? undefined : role);
  assert.deepEqual(new Set(catalog.deferred.keys()), new Set(expected.operations.keys()));
  assert.deepEqual(new Set(catalog.skills.keys()), expected.procedures);
  for (const [name, schema] of expected.operations) {
    const selected = target(name);
    assert.ok("name" in selected && selected.name === name, name);
    assert.equal(catalog.deferred.get(name)?.inputSchema, schema, name);
  }
  if (expected.domains.length === 0) assert.equal(prompt, wireNull);
  for (const provider of expected.domains) {
    assert.ok(prompt?.content.includes(provider));
    const overview = `${provider}__overview`;
    const first = (await search(overview))[0];
    assert.ok(first && "skill" in first && first.skill === overview, overview);
  }
  if (role === UserRole.Public) {
    assert.ok(!prompt?.content.includes("github"));
    assert.ok("issue" in target("github__delete_repository"));
    assert.ok(
      catalog.skills
        .get("commit-overflow__saving")
        ?.markdown.includes("commit-overflow__save_post"),
    );
  }
  if (role === UserRole.Admin) {
    const results = await search("buffer__channels");
    assert.ok(results.some((entry) => "tool" in entry && entry.tool === "buffer__channels"));
    assert.ok(results.some((entry) => "skill" in entry && entry.skill === "buffer__channels"));
  }
  console.log(role ?? "anonymous", catalog.deferred.size, catalog.skills.size);
}
