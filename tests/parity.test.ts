/** @fileoverview Compare the feature map with the actual command and tool builders. */
import { expect, test } from "bun:test";

import { z } from "zod";

import { catalog } from "../agent/lib/providers/catalog.ts";
import { remote } from "../agent/lib/providers/policy.ts";
import { definitions } from "../community/register-commands.ts";
import baseline from "../docs/production-features.json" with { type: "json" };
import { wireNull } from "../shared/wire.ts";

const option = z.object({
  name: z.string(),
  type: z.number().default(1),
  required: z.boolean().optional(),
  autocomplete: z.boolean().optional(),
  default_member_permissions: z.string().nullish(),
  min_length: z.number().optional(),
  max_length: z.number().optional(),
  choices: z.array(z.looseObject({ name: z.string() })).optional(),
  options: z.array(z.looseObject({ name: z.string() })).optional(),
});
test("the live command shapes and retained production provider inventory match", () => {
  const choices = new Map<string, unknown[]>();
  function visit(prefix: string, entries: unknown[]) {
    for (const entry of entries) {
      const node = option.parse(entry);
      const path = prefix + "/" + node.name;
      choices.set(path, [
        node.type,
        node.required ?? false,
        node.autocomplete ?? false,
        node.default_member_permissions ?? wireNull,
        node.min_length ?? 0,
        node.max_length ?? wireNull,
        node.choices ?? wireNull,
      ]);
      visit(path, node.options ?? []);
    }
  }
  visit("", definitions());
  for (const [key, signature] of Object.entries(baseline.commands))
    expect(choices.get(key), key).toEqual(signature);
  expect(choices.has("/commit-overflow/rehearse")).toBe(false);

  const replacements = new Map(Object.entries(baseline.mcpReplacements));
  const consolidated = new Map(Object.entries(baseline.consolidated));
  for (const [domain, names] of Object.entries(baseline.providers)) {
    if (["outreach", "finance", "shopping"].includes(domain)) {
      expect([...catalog.values()].some((op) => op.domain === domain)).toBe(false);
      continue;
    }
    for (const name of names) {
      const key = domain + "/" + name;
      if (domain === "discord" && ["assign_role", "remove_role", "send_message"].includes(name)) {
        expect(remote.has("discord__" + name)).toBe(false);
        continue;
      }
      const mcp = replacements.get(key) ?? domain + "__" + name;
      const local = (consolidated.get(key) ?? [name]).every((tool) =>
        catalog.has(domain + "_" + tool),
      );
      expect([remote.has(mcp), local].filter(Boolean), key).toHaveLength(1);
    }
  }
  for (const key of replacements.values()) expect(remote.has(key), key).toBe(true);
});
