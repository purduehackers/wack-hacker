import { UserRole, roleAtLeast } from "@repo/shared/discord";
import { z } from "zod";

const role = z.enum(UserRole);
const descriptor = z.looseObject({ minRole: role });

/** Read the runtime's policy because a registry can omit a tool's minimum role. */
export const capabilityRuntime = z.looseObject({
  subagentDescriptor: descriptor,
  descriptorForTool: z.function({ input: [z.string()], output: descriptor }),
});

interface Domain {
  readonly name: string;
  readonly base: readonly string[];
  readonly skills: readonly {
    readonly name: string;
    readonly minRole: UserRole;
    readonly tools: readonly string[];
  }[];
  readonly runtime: z.output<typeof capabilityRuntime>;
}

/** Entering a subagent requires its minimum role, even for public tools. */
export function admittedRole(runtime: Domain["runtime"], minimum: UserRole) {
  const floor = runtime.subagentDescriptor.minRole;
  return roleAtLeast(minimum, floor) ? minimum : floor;
}

/** Eve exposes tools independently of skill loading. Keep each skill's access separate from its tools. */
export function capabilityPaths({ name, base, skills, runtime }: Domain) {
  const paths = new Map<string, UserRole>([[name, runtime.subagentDescriptor.minRole]]);
  function addTools(prefix: string, names: readonly string[]) {
    for (const tool of names) {
      paths.set(
        `${prefix}/${tool}`,
        admittedRole(runtime, runtime.descriptorForTool(tool).minRole),
      );
    }
  }
  addTools(`${name}/base`, base);
  for (const skill of skills) {
    const prefix = `${name}/skills/${skill.name}`;
    paths.set(prefix, admittedRole(runtime, skill.minRole));
    addTools(prefix, skill.tools);
  }
  return paths;
}

/** New paths may ship independently. Removing a path or changing access requires a baseline review. */
export function compareCapabilities(current: ReadonlyMap<string, UserRole>, baseline: unknown) {
  const expected = z.record(z.string().min(1), role).safeParse(baseline);
  if (!expected.success) return [`Invalid baseline: ${z.prettifyError(expected.error)}`];
  const entries = Object.entries(expected.data);
  if (entries.length === 0) return ["Empty capability baseline"];
  const problems: string[] = [];
  for (const [path, minimum] of entries) {
    const actual = current.get(path);
    if (actual === undefined) problems.push(`Missing ${path}`);
    else if (actual !== minimum) problems.push(`${path} changed from ${minimum} to ${actual}`);
  }
  return problems;
}
