/** @fileoverview Expose the specialist's policy and live Zod schemas under a stable provider namespace. */
import { panic } from "better-result";
import type { SessionAuthContext } from "eve/context";
import type { ToolContext } from "eve/tools";
import type { ApprovalContext, ApprovalResponseContext } from "eve/tools/approval";

import { subagentDiscoverable } from "../policy/discovery.ts";
import type { createDomainRuntime } from "../policy/domain-runtime.ts";
import type { DomainToolRegistry } from "../policy/domain-tools.ts";
import {
  resolveIntegrationSkills,
  type IntegrationSkillDefinition,
} from "../policy/skill-catalog.ts";

/** Narrow the operation against this runtime before accessing a credentialed callback. */
export function integrationDomain<R extends DomainToolRegistry>(
  runtime: ReturnType<typeof createDomainRuntime<R>>,
  skills: readonly IntegrationSkillDefinition[],
  instructions: string,
) {
  const { name, minRole } = runtime.subagentDescriptor;
  const names = Object.keys(runtime.tools);
  function operation(key: string) {
    if (!runtime.isToolName(key)) return panic(`Unknown operation in ${name}: ${key}`);
    return key;
  }
  return {
    name,
    tools: runtime.tools,
    skills,
    instructions,
    discoverable: (current: SessionAuthContext | null | undefined) =>
      subagentDiscoverable(current, runtime.subagentDescriptor),
    visibleToolNames: async (current: SessionAuthContext | null | undefined) =>
      current === undefined ? [] : await runtime.visibleToolNames(current, names),
    visibleSkills: (current: SessionAuthContext | null | undefined) =>
      resolveIntegrationSkills(current, skills, minRole),
    descriptor: (key: string) => runtime.descriptorForTool(operation(key)),
    approval: (key: string, ctx: ApprovalContext) =>
      runtime.root.approvalForTool(operation(key), ctx),
    approvalResponse: (key: string, ctx: ApprovalResponseContext) =>
      runtime.root.approvalResponseForTool(operation(key), ctx),
    execute: (key: string, input: unknown, ctx: ToolContext) =>
      runtime.root.executeTool(operation(key), input, ctx),
    spec: (key: string) => {
      const value = runtime.tools[operation(key)];
      if (value === undefined) return panic(`Missing definition in ${name}: ${key}`);
      return value;
    },
  };
}
