/** @fileoverview Compare the feature map with the actual command and tool builders. */

import { expect, test } from "bun:test";

import { z } from "zod";

import { definitions } from "../../bot/register-commands.ts";
import { catalog, operations } from "../agent/lib/providers/catalog.ts";
import { remote } from "../agent/lib/providers/policy.ts";
import { decide } from "../lib/policy.ts";
import { wireNull } from "../lib/wire.ts";
import baseline from "./fixtures/production-features.json" with { type: "json" };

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
test("the remaining bot commands preserve their options and the agent owns workflows", () => {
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
    if (/^\/(ping|commit-overflow)(?:\/|$)/u.test(key))
      expect(choices.get(key), key).toEqual(signature);
  expect(definitions().map((d) => d.name)).toEqual(["ping", "commit-overflow"]);
  for (const key of ["events_hack_night", "events_image_drop", "badges_submit"])
    expect(operations.get(key)?.spec.access.risk, key).toBe("write");
  for (const key of ["commit-overflow_set_notifications", "create_phack_link"])
    expect(operations.get(key)?.spec.access.risk, key).toBe("edit");
  expect(choices.has("/commit-overflow/rehearse")).toBe(false);
});

test("onboarding separates workspace access from team assignment and retains Buffer history", () => {
  for (const [workspace, team] of [
    ["github_invite_org_member", "github_add_team_member"],
    ["sentry_add_member_to_platform", "sentry_add_team_member"],
    ["linear_invite_user", "linear__AddTeamMember"],
    ["vercel_invite_team_member", "vercel_add_project_member"],
  ] as const) {
    for (const key of [workspace, team]) {
      const operation = remote.get(key) ?? catalog.get(key);
      const effect = operation?.spec.access.risk;
      expect(effect, key).toBe("membership");
      expect(decide("organizer", "team", effect), key).toBe("deny");
      expect(decide("admin", "team", effect), key).toBe("ask_second_admin");
    }
  }
  expect(catalog.get("buffer_metric_snapshots")?.spec.access.risk).toBe("read");
  expect(remote.has("buffer__list_posts")).toBe(true);
  for (const { domain, name } of catalog.values())
    expect(remote.has(domain + "__" + name), name).toBe(false);
  for (const role of ["assign_role", "remove_role", "send_message"])
    expect(remote.has("discord__" + role)).toBe(false);
});
