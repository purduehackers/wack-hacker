/** Policy distinguishes visibility of a specialist from permission to run its tools. */
export const CapabilityKind = {
  Subagent: "subagent",
  Tool: "tool",
  Skill: "skill",
} as const;
export type CapabilityKind = (typeof CapabilityKind)[keyof typeof CapabilityKind];
