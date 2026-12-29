/**
 * @fileoverview Derive root discovery from specialist permissions independently of the root catalog.
 * This catches a missing provider or a changed role even if the specialist baseline still passes.
 */
import { DISCORD_IDS, roleAtLeast, UserRole } from "@repo/shared/discord";
import type { SessionAuthContext } from "eve/context";
import type { SkillDefinition } from "eve/skills";
import type { DynamicToolEntry } from "eve/tools";
import { z } from "zod";

import { proposalSchema } from "../../agent/lib/policy/approval-copy.ts";
import type { Registry } from "./capability-registry.ts";

const roles = {
  [UserRole.Public]: [],
  [UserRole.Organizer]: [DISCORD_IDS.roles.ORGANIZER],
  [UserRole.Admin]: [DISCORD_IDS.roles.ADMIN],
};

/** Discord member roles take precedence over a previously asserted admin role. */
export function catalogPrincipal(role: UserRole) {
  return {
    authenticator: "discord",
    principalType: "user",
    principalId: "100000000000000001",
    attributes: { memberRoles: roles[role], role: UserRole.Admin, source: "chat" },
  } satisfies SessionAuthContext;
}

const tool = z.looseObject({
  deferred: z.literal(true),
  availableInSubagents: z.literal(false),
  inputSchema: z.instanceof(z.ZodType),
  approval: z.looseObject({ request: z.function(), response: z.function() }),
  execute: z.function(),
});
const skill = z.looseObject({
  deferred: z.literal(true),
  content: z.string().trim().min(1),
});
// Eve accepts a leading digit on a skill, while a tool must start with a letter.
const toolName = /^(?!eve(?:__|$))[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
const skillName = /^(?!eve(?:__|$))[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

function expectedDiscovery(registries: readonly Registry[], role: UserRole | undefined) {
  const tools = new Map<string, z.ZodType>();
  const skills = new Set<string>();
  if (role === undefined) return { tools, skills };
  for (const registry of registries) {
    const { name, runtime } = registry;
    if (!roleAtLeast(role, runtime.subagentDescriptor.minRole)) continue;
    skills.add(`${name}__overview`);
    for (const entry of registry.skills) {
      if (roleAtLeast(role, entry.minRole)) skills.add(`${name}__${entry.name}`);
    }
    for (const [operation, spec] of Object.entries(registry.tools)) {
      if (roleAtLeast(role, runtime.descriptorForTool(operation).minRole)) {
        tools.set(`${name}__${operation}`, proposalSchema(spec));
      }
    }
  }
  return { tools, skills };
}

/** Eve keeps tools and skills in separate namespaces. Buffer has both kinds with the same name. */
export function compareCatalog(
  registries: readonly Registry[],
  role: UserRole | undefined,
  tools: Readonly<Record<string, DynamicToolEntry>>,
  skills: Readonly<Record<string, SkillDefinition>>,
) {
  const expected = expectedDiscovery(registries, role);
  const problems: string[] = [];
  for (const [name, entry] of Object.entries(tools)) {
    const input = expected.tools.get(name);
    if (!input) problems.push(`Unexpected tool ${name}`);
    if (!toolName.test(name)) problems.push(`Invalid tool name ${name}`);
    const parsed = tool.safeParse(entry);
    if (!parsed.success)
      problems.push(`Invalid deferred tool ${name}: ${z.prettifyError(parsed.error)}`);
    else if (input && parsed.data.inputSchema !== input)
      problems.push(`Wrong input schema for ${name}`);
    expected.tools.delete(name);
  }
  for (const [name, entry] of Object.entries(skills)) {
    if (!expected.skills.delete(name)) problems.push(`Unexpected skill ${name}`);
    if (!skillName.test(name)) problems.push(`Invalid skill name ${name}`);
    if (!skill.safeParse(entry).success) problems.push(`Invalid deferred skill ${name}`);
  }
  for (const name of expected.tools.keys()) problems.push(`Missing tool ${name}`);
  for (const name of expected.skills) problems.push(`Missing skill ${name}`);
  return problems.map((issue) => `${role ?? "anonymous"}: ${issue}`);
}
