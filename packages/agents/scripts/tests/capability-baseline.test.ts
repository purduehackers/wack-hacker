import { expect, test } from "bun:test";

import { UserRole } from "@repo/shared/discord";
import { z } from "zod";

import baseline from "../../capabilities/migration-baseline.json";
import { capabilityPaths, compareCapabilities } from "../lib/capability-baseline.ts";
import type { Registry } from "../lib/capability-registry.ts";
import { renderSubagentReadme } from "../lib/subagent-readme.ts";

function fixture(floor: UserRole = UserRole.Organizer, deletion: UserRole = UserRole.Admin) {
  return capabilityPaths({
    name: "buffer",
    base: ["posts"],
    skills: [{ name: "publishing", minRole: UserRole.Organizer, tools: ["posts", "delete_post"] }],
    runtime: {
      subagentDescriptor: { minRole: floor },
      descriptorForTool: (name) => ({ minRole: name === "posts" ? UserRole.Public : deletion }),
    },
  });
}

test("the migration baseline covers the existing providers, skills and distinct tools", () => {
  const inventory = Object.keys(baseline);
  const tools = new Set<string>();
  const domains = inventory.filter((path) => !path.includes("/"));
  const skills = inventory.filter((path) => /^[^/]+\/skills\/[^/]+$/u.test(path));
  for (const path of inventory) {
    const [, domain, tool] = /^([^/]+)\/(?:base|skills\/[^/]+)\/([^/]+)$/u.exec(path) ?? [];
    if (domain && tool) tools.add(`${domain}/${tool}`);
  }
  expect(domains.length).toBeGreaterThanOrEqual(14);
  expect(skills.length).toBeGreaterThanOrEqual(118);
  expect(tools.size).toBeGreaterThanOrEqual(726);
  expect(baseline["commit-overflow/skills/saving/save_post"]).toBe(UserRole.Public);
  expect(baseline["buffer/skills/publishing/delete_post"]).toBe(UserRole.Admin);
});

test("moving a tool out of a skill fails even if base discovery still includes it", () => {
  const current = fixture();
  const expected = Object.fromEntries(current);
  current.set("buffer/base/channels", UserRole.Organizer);
  expect(compareCapabilities(current, expected)).toEqual([]);
  for (const path of Object.keys(expected)) {
    const copy = new Map(current);
    copy.delete(path);
    expect(compareCapabilities(copy, expected)).toEqual([`Missing ${path}`]);
  }
});

test("role changes in either direction need review even with every tool still present", () => {
  const baselinePaths = Object.fromEntries(fixture());
  expect(baselinePaths["buffer/base/posts"]).toBe(UserRole.Organizer);
  expect(
    compareCapabilities(fixture(UserRole.Organizer, UserRole.Organizer), baselinePaths),
  ).toEqual(["buffer/skills/publishing/delete_post changed from admin to organizer"]);
  const current = capabilityPaths({
    name: "commit-overflow",
    base: ["get_project"],
    skills: [],
    runtime: {
      subagentDescriptor: { minRole: UserRole.Public },
      descriptorForTool: () => ({ minRole: UserRole.Organizer }),
    },
  });
  expect(compareCapabilities(current, { "commit-overflow/base/get_project": "public" })).toEqual([
    "commit-overflow/base/get_project changed from public to organizer",
  ]);
});

test("invalid baseline data cannot silently turn off the migration check", () => {
  expect(compareCapabilities(fixture(), {})).toEqual(["Empty capability baseline"]);
  expect(compareCapabilities(fixture(), { buffer: "unknown-role" })[0]).toContain(
    "Invalid baseline",
  );
});

test("generated tables preserve provider notes and show the subagent's minimum role", () => {
  const registry: Registry = {
    name: "buffer",
    base: ["posts"],
    skills: [],
    tools: {
      posts: {
        description: "Read posts.",
        access: { risk: "read" },
        input: z.strictObject({}),
        execute: () => [],
      },
    },
    runtime: {
      subagentDescriptor: { minRole: UserRole.Organizer },
      descriptorForTool: () => ({ minRole: UserRole.Public }),
    },
  };
  const notes = "# Buffer\n\nPublishing notes.";
  const rendered = renderSubagentReadme(registry, notes);
  expect(rendered.startsWith(notes)).toBe(true);
  expect(rendered).toContain("| `posts` | read | organizer |");
  expect(renderSubagentReadme(registry, rendered)).toBe(rendered);
});
