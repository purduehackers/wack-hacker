/** @fileoverview Compare the feature map with the actual command and tool builders. */
import { expect, test } from "bun:test";

import { z } from "zod";

import { catalog } from "../agent/lib/providers/catalog.ts";
import { discordPolicy } from "../agent/lib/providers/discord.ts";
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
test("the live command shapes and production provider inventory remain available", () => {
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

  const actual = Array.from(catalog.values(), (item) => item.domain + "/" + item.name).sort();
  const original = Object.entries(baseline.providers)
    .filter(([domain]) => domain !== "discord")
    .flatMap(([provider, tools]) => tools.map((tool) => provider + "/" + tool));
  expect(actual).toEqual([...original, "discord/position_role"].sort());
  const migrated = new Map([
    ["add_member_to_platform", "create_invite"],
    ["remove_member_from_platform", "kick_member"],
  ]);
  for (const name of baseline.providers.discord)
    expect(discordPolicy.has("discord__" + (migrated.get(name) ?? name)), name).toBe(true);
});
