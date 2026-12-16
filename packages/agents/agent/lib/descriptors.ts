import { UserRole } from "@repo/shared/discord";

import {
  CapabilityKind,
  Confirmation,
  RiskLevel,
  type CapabilityDescriptor,
} from "./policy/types.ts";

export const CORE_TOOL_DESCRIPTORS = {
  commit_overflow_pfp: {
    kind: CapabilityKind.Tool,
    name: "commit_overflow_pfp",
    minRole: UserRole.Public,
    risk: RiskLevel.Write,
    confirmation: Confirmation.None,
  },
  render_chart: {
    kind: CapabilityKind.Tool,
    name: "render_chart",
    minRole: UserRole.Organizer,
    risk: RiskLevel.Write,
    confirmation: Confirmation.None,
  },
  publish_artifact: {
    kind: CapabilityKind.Tool,
    name: "publish_artifact",
    minRole: UserRole.Organizer,
    risk: RiskLevel.Write,
    confirmation: Confirmation.None,
  },
  documentation: {
    kind: CapabilityKind.Tool,
    name: "documentation",
    minRole: UserRole.Public,
    risk: RiskLevel.Read,
    confirmation: Confirmation.None,
  },
  web_search: {
    kind: CapabilityKind.Tool,
    name: "web_search",
    minRole: UserRole.Public,
    risk: RiskLevel.Read,
    confirmation: Confirmation.None,
  },
  resolve_organizer: {
    kind: CapabilityKind.Tool,
    name: "resolve_organizer",
    minRole: UserRole.Public,
    risk: RiskLevel.Read,
    confirmation: Confirmation.None,
  },
  create_phack_link: {
    kind: CapabilityKind.Tool,
    name: "create_phack_link",
    minRole: UserRole.Organizer,
    risk: RiskLevel.Write,
    confirmation: Confirmation.None,
  },
  list_audit_log: {
    kind: CapabilityKind.Tool,
    name: "list_audit_log",
    minRole: UserRole.Admin,
    risk: RiskLevel.Read,
    confirmation: Confirmation.None,
  },
} as const satisfies Record<string, CapabilityDescriptor>;

export type CoreToolName = keyof typeof CORE_TOOL_DESCRIPTORS;
