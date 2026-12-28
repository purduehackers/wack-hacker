import { expect, test } from "bun:test";

import { UserRole } from "@repo/shared/discord";
import { defineSkill } from "eve/skills";
import { defineTool } from "eve/tools";
import { z } from "zod";

import { qualifyReferences } from "../../agent/lib/catalog/names.ts";
import type { Registry } from "../lib/capability-registry.ts";
import { compareCatalog } from "../lib/catalog-parity.ts";

const input = z.strictObject({ post: z.string() });
const spec = {
  description: "Save a post",
  access: { risk: "write", minRole: UserRole.Public },
  input,
  execute: () => "saved",
} as const;
const provider: Registry = {
  name: "commit-overflow",
  base: ["save_post"],
  tools: { save_post: spec },
  skills: [],
  runtime: {
    subagentDescriptor: { minRole: UserRole.Public },
    descriptorForTool: () => ({ minRole: UserRole.Public }),
  },
};
const name = "commit-overflow__save_post";
const operation = defineTool({
  description: spec.description,
  inputSchema: input,
  execute: spec.execute,
  approval: {
    request: () => "not-applicable",
    response: () => ({ status: "allowed" as const }),
  },
  deferred: true,
  availableInSubagents: false,
});
const skills = {
  "commit-overflow__overview": defineSkill({
    content: "Save a post after its author requests it.",
    description: "Commit Overflow",
    deferred: true,
  }),
};

test("direct catalogs distinguish members from anonymous sessions", () => {
  const tools = { [name]: operation };
  expect(compareCatalog([provider], UserRole.Public, tools, skills)).toEqual([]);
  expect(compareCatalog([provider], UserRole.Public, {}, skills)).toEqual([
    `public: Missing tool ${name}`,
  ]);
  expect(compareCatalog([provider], undefined, {}, {})).toEqual([]);
  expect(compareCatalog([provider], undefined, tools, skills)).toEqual([
    `anonymous: Unexpected tool ${name}`,
    "anonymous: Unexpected skill commit-overflow__overview",
  ]);
});

test("unchanged counts cannot hide a mismatched schema, approval, scope or name", () => {
  const compare = (changes: Partial<typeof operation>) =>
    compareCatalog([provider], UserRole.Public, { [name]: { ...operation, ...changes } }, skills);
  expect(compare({ inputSchema: z.strictObject({ post: z.string().min(2) }) })).toEqual([
    `public: Wrong input schema for ${name}`,
  ]);
  for (const changes of [{ deferred: false }, { availableInSubagents: true }]) {
    expect(compare(changes)[0]).toContain("Invalid deferred tool");
  }
  expect(compare({ approval: () => "not-applicable" })[0]).toContain("Invalid deferred tool");
  const longName = "commit-overflow__" + "a".repeat(48);
  expect(compareCatalog([provider], UserRole.Public, { [longName]: operation }, skills)).toContain(
    `public: Invalid tool name ${longName}`,
  );
  expect(
    compareCatalog(
      [provider],
      UserRole.Public,
      {},
      { [longName]: skills["commit-overflow__overview"] },
    ),
  ).toContain(`public: Invalid skill name ${longName}`);
});

test("root procedures qualify local references but leave ordinary words, URLs and paths intact", () => {
  const untouched = "Use channels at https://example.com/path?op=create_post or /create_post.";
  const markdown = `Read \`channels\` and \`publishing\`. Run create_post or buffer__create_post. ${untouched}`;
  expect(qualifyReferences(markdown, "buffer", ["channels", "create_post"], ["publishing"])).toBe(
    `Read \`buffer__channels\` and \`buffer__publishing\`. Run buffer__create_post or buffer__create_post. ${untouched}`,
  );
});
