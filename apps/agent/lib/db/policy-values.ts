/** @fileoverview Policy decisions and audit rows share these persisted string values. */

/** What a tool does to the world. Drives the role and confirmation defaults. */
export const RiskLevel = {
  /** Pure retrieval. */
  Read: "read",
  /** Recoverable, team-internal mutation. */
  Write: "write",
  /** Irreversible, externally visible, or touching money, people, privileges. */
  Destructive: "destructive",
} as const;

export type RiskLevel = (typeof RiskLevel)[keyof typeof RiskLevel];

/** Who must sign off before a gated tool runs. */
export const ConfirmMode = {
  None: "none",
  /** The requester approves their own call. */
  Self: "self",
  /** Someone *other than* the requester must approve. */
  SecondParty: "second-party",
} as const;

export type ConfirmMode = (typeof ConfirmMode)[keyof typeof ConfirmMode];

/** Where a turn originated. Scheduled fires carry re-resolved roles. */
export const PolicySource = {
  Chat: "chat",
  Scheduled: "scheduled",
} as const;

export type PolicySource = (typeof PolicySource)[keyof typeof PolicySource];

/** Lifecycle stages recorded in the durable audit log. */
export const AuditDecision = {
  Requested: "requested",
  Approved: "approved",
  Denied: "denied",
  Timeout: "timeout",
  Executed: "executed",
  /** The tool ran and threw. */
  Failed: "failed",
  /** Delivery failed before the tool could run. */
  PromptFailed: "prompt_failed",
} as const;

export type AuditDecision = (typeof AuditDecision)[keyof typeof AuditDecision];
