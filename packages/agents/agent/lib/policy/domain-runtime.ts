/** @fileoverview Enforce the domain and tool permissions at discovery, approval and invocation. */
import { AuditDecision } from "@repo/shared/db/enums";
import { UserRole, roleAtLeast, type UserRole as UserRoleValue } from "@repo/shared/discord";
import {
  Forbidden,
  httpStatusOf,
  messageOf,
  RateLimited,
  serializeError,
  Transient,
  UpstreamError,
  type Unauthenticated,
} from "@repo/shared/errors";
import { Err, isTaggedError, Ok, panic, Result } from "better-result";
import type { ToolContext } from "eve/tools";
import type {
  ApprovalContext,
  ApprovalResponseContext,
  ApprovalResponseDecision,
  ApprovalStatus,
} from "eve/tools/approval";
import { z } from "zod";

import { qualifiedName } from "../catalog/names.ts";
import { assertToolOutput, type JsonValue } from "../serialization.ts";
import { providerInput } from "./approval-copy.ts";
import { authorizeApproval, expectedApproverRole, type ExecutionAuthority } from "./approval.ts";
import type { DomainToolName, DomainToolRegistry, DomainToolSpec } from "./domain-tools.ts";
import { decideCapability } from "./engine.ts";
import { requirePrincipal } from "./principal.ts";
import { getApprovalPolicyStore, getAuditStore, readBudgetContext } from "./stores.ts";
import {
  CapabilityKind,
  Confirmation,
  RiskLevel,
  type CapabilityDecision,
  type CapabilityDescriptor,
  type PolicyPrincipal,
} from "./types.ts";

type ProviderFailure = RateLimited | Transient | UpstreamError;

export interface DomainRuntimeAdapter<R extends DomainToolRegistry> {
  readonly domain: string;
  readonly label: string;
  readonly service: string;
  readonly tools: R;
  /** Default to organizer access. Commit Overflow explicitly admits public members. */
  readonly subagentMinRole?: UserRoleValue;
  /** Supply only the credentials that this domain's tools declare in `requires`. */
  readonly credentials?: Readonly<Record<string, string | undefined>>;
  readonly configurationError?: (
    name: DomainToolName<R>,
    input: unknown,
  ) => Result<void, UpstreamError>;
  readonly mapFailure?: (cause: unknown, operation: string) => ProviderFailure;
  readonly projectAuditInput?: (input: unknown, name: DomainToolName<R>) => unknown;
  readonly projectOutput?: (output: unknown, name: DomainToolName<R>) => JsonValue;
  readonly sanitizeErrorText?: (text: string) => string;
}

/** Convert provider transport errors into the same failure types as explicit tool errors. */
export function standardFailure(
  service: string,
  cause: unknown,
  operation: string,
  sanitize: (text: string) => string = String,
): ProviderFailure {
  const status = httpStatusOf(cause);
  if (status === 429) return new RateLimited({ service, retryAfterMs: 1_000 });
  if (status !== undefined && status >= 500) {
    return new Transient({ operation, detail: sanitize(String(cause)) });
  }
  return new UpstreamError({
    service,
    status: status ?? 500,
    detail: sanitize(messageOf(cause)),
  });
}

function denied(required: string, actual: string, subject: string) {
  return { ok: false, error: serializeError(new Forbidden({ required, actual, subject })) };
}

function hasToolName<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  value: string,
): value is DomainToolName<R> {
  return Object.hasOwn(adapter.tools, value);
}

function toolSpecOf<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  name: DomainToolName<R>,
): DomainToolSpec {
  const spec: DomainToolSpec | undefined = adapter.tools[name];
  if (spec === undefined) panic(`Unknown ${adapter.domain} tool: ${name}`);
  return spec;
}

function descriptorOf<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  name: DomainToolName<R>,
): CapabilityDescriptor {
  const access = toolSpecOf(adapter, name).access;
  const descriptor = {
    kind: CapabilityKind.Tool,
    name,
    minRole:
      access.minRole ?? (access.risk === RiskLevel.Read ? UserRole.Public : UserRole.Organizer),
    risk: access.risk,
  } satisfies CapabilityDescriptor;
  return access.confirm === undefined
    ? descriptor
    : { ...descriptor, confirmation: access.confirm };
}

function effectiveDescriptor<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  name: DomainToolName<R>,
): CapabilityDescriptor {
  const descriptor = descriptorOf(adapter, name);
  const entryRole = adapter.subagentMinRole ?? UserRole.Organizer;
  return roleAtLeast(descriptor.minRole, entryRole)
    ? descriptor
    : { ...descriptor, minRole: entryRole };
}

interface AuditEntry<R extends DomainToolRegistry> {
  readonly adapter: DomainRuntimeAdapter<R>;
  readonly principal: PolicyPrincipal;
  readonly name: DomainToolName<R>;
  readonly input: unknown;
  readonly decision: AuditDecision;
  readonly decidedBy: string | undefined;
}

async function recordAudit<R extends DomainToolRegistry>(entry: AuditEntry<R>): Promise<void> {
  const { adapter, principal, name, input, decision, decidedBy } = entry;
  const spec = toolSpecOf(adapter, name);
  const recorded = await getAuditStore().record({
    principal,
    delegate: adapter.domain,
    tool: name,
    risk: spec.access.risk,
    input: adapter.projectAuditInput?.(input, name) ?? input,
    decision,
    reason: spec.access.reason,
    decidedBy,
  });
  if (Result.isError(recorded)) {
    // Audit availability must not turn a completed upstream action into a replay.
    console.warn(`${adapter.domain} audit append unavailable`, serializeError(recorded.error));
  }
}

function visibleToolNamesOf<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  current: ApprovalContext["session"]["auth"]["current"],
  candidates: readonly string[],
): DomainToolName<R>[] {
  const principal = requirePrincipal(current);
  if (Result.isError(principal)) return [];
  // The budget controls execution alone. Skip a Redis request for each catalog lookup.
  return candidates.filter((toolName): toolName is DomainToolName<R> => {
    if (!hasToolName(adapter, toolName)) return false;
    const decision = decideCapability(principal.value, effectiveDescriptor(adapter, toolName));
    return !Result.isError(decision) && decision.value.discover;
  });
}

type CapabilityRuling = ReturnType<typeof decideCapability>;

function approvalDenialReason<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  decision: CapabilityRuling,
): string {
  if (Result.isError(decision)) return decision.error.message;
  if (decision.value.denial === "budget") return "Daily AI token budget reached.";
  if (decision.value.denial === "confirmation") {
    return "Scheduled actions cannot run tools that require confirmation.";
  }
  return `Policy denied this ${adapter.label} action.`;
}

async function requestSecondPartyApproval<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  name: DomainToolName<R>,
  descriptor: CapabilityDescriptor,
  ctx: ApprovalContext,
  principal: PolicyPrincipal,
): Promise<ApprovalStatus> {
  const stored = await getApprovalPolicyStore().putSecondParty(ctx.session.id, ctx.callId, {
    domain: adapter.domain,
    requesterUserId: principal.userId,
    mode: "second-party",
    minApproverRole: expectedApproverRole(descriptor.minRole),
    tool: descriptor.name,
    risk: descriptor.risk,
  });
  const entry = {
    adapter,
    principal,
    name,
    input: providerInput(ctx.toolInput),
    decidedBy: undefined,
  };
  if (Result.isError(stored)) {
    await recordAudit({ ...entry, decision: AuditDecision.Denied });
    return { type: "denied", reason: "Second-party approval policy could not be persisted." };
  }
  await recordAudit({ ...entry, decision: AuditDecision.Requested });
  return "user-approval";
}

async function approvalFor<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  name: DomainToolName<R>,
  descriptor: CapabilityDescriptor,
  ctx: ApprovalContext,
): Promise<ApprovalStatus> {
  if (ctx.toolName !== descriptor.name) return { type: "denied", reason: "Tool name mismatch." };
  const principal = requirePrincipal(ctx.session.auth.current);
  if (Result.isError(principal)) {
    return { type: "denied", reason: principal.error.message };
  }
  const context = await readBudgetContext(principal.value, adapter.domain);
  const decision = decideCapability(principal.value, descriptor, context);
  const entry = {
    adapter,
    principal: principal.value,
    name,
    input: providerInput(ctx.toolInput),
    decidedBy: undefined,
  };
  if (Result.isError(decision) || !decision.value.execute || decision.value.approve === "deny") {
    await recordAudit({ ...entry, decision: AuditDecision.Denied });
    return { type: "denied", reason: approvalDenialReason(adapter, decision) };
  }
  if (decision.value.approve === Confirmation.None) return "not-applicable";
  if (decision.value.approve === Confirmation.SecondParty) {
    return await requestSecondPartyApproval(adapter, name, descriptor, ctx, principal.value);
  }
  await recordAudit({ ...entry, decision: AuditDecision.Requested });
  return "user-approval";
}

function readApproval(sessionId: string, callId: string) {
  return getApprovalPolicyStore().read(sessionId, callId);
}

async function approvalResponseFor<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  capability: CapabilityDescriptor,
  ctx: ApprovalResponseContext,
): Promise<ApprovalResponseDecision> {
  const authorized = await authorizeApproval(
    {
      capability,
      domain: adapter.domain,
      sessionId: ctx.session.id,
      callId: ctx.request.callId,
      toolName: ctx.request.toolName,
      requester: ctx.request.principal,
      responder: ctx.response.principal,
    },
    readApproval,
  );
  return Result.isError(authorized)
    ? { status: "rejected", reason: authorized.error.message }
    : { status: "allowed" };
}

async function executionAuthorityOf<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  capability: CapabilityDescriptor,
  ctx: ToolContext,
): Promise<Result<ExecutionAuthority, Forbidden | Unauthenticated>> {
  const requester = ctx.session.auth.current;
  if (ctx.toolName !== capability.name) {
    return Result.err(
      new Forbidden({ required: capability.name, actual: ctx.toolName, subject: "tool identity" }),
    );
  }
  if (ctx.approval === undefined)
    return requirePrincipal(requester).map((principal) => ({ principal }));
  return authorizeApproval(
    {
      capability,
      domain: adapter.domain,
      sessionId: ctx.session.id,
      callId: ctx.callId,
      toolName: ctx.toolName,
      requester,
      responder: ctx.approval.responder,
    },
    readApproval,
  );
}

/** The denial subject reported to the model when policy refuses execution. */
function executionDenialSubject(
  capability: CapabilityDescriptor,
  denial: CapabilityDecision["denial"],
): string {
  if (denial === "confirmation") return "a confirmation-free scheduled action";
  if (denial === "budget") return "available daily token budget";
  return capability.minRole;
}

/** Runs the provider call itself, mapping any thrown cause onto a provider failure. */
async function runToolExecution<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  spec: DomainToolSpec,
  name: DomainToolName<R>,
  parsedInput: unknown,
  ctx: ToolContext,
) {
  const operation = `execute ${adapter.label} tool ${name}`;
  const failure = (cause: unknown) =>
    adapter.mapFailure?.(cause, operation) ??
    standardFailure(adapter.service, cause, operation, adapter.sanitizeErrorText);
  const executed = await Result.tryPromise({
    try: async () => {
      const output = await spec.execute(parsedInput, ctx);
      if (output instanceof Err) {
        return Result.err(isTaggedError(output.error) ? output.error : failure(output.error));
      }
      const value = output instanceof Ok ? output.value : output;
      return Result.ok(
        adapter.projectOutput === undefined
          ? assertToolOutput(value)
          : adapter.projectOutput(value, name),
      );
    },
    catch: failure,
  });
  return Result.flatten(executed);
}

/** Only plain JSON crosses the Eve boundary. */
async function executeToolFor<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  name: DomainToolName<R>,
  capability: CapabilityDescriptor,
  input: unknown,
  ctx: ToolContext,
): Promise<unknown> {
  const authority = await executionAuthorityOf(adapter, capability, ctx);
  if (Result.isError(authority)) return { ok: false, error: serializeError(authority.error) };
  const { principal, decidedBy } = authority.value;
  const entry = { adapter, principal, name, input, decidedBy };
  const policyContext = await readBudgetContext(principal, adapter.domain);
  const decision = decideCapability(principal, capability, policyContext);
  if (Result.isError(decision)) {
    return { ok: false, error: serializeError(decision.error) };
  }
  if (!decision.value.execute || decision.value.approve === "deny") {
    await recordAudit({ ...entry, decision: AuditDecision.Denied });
    return denied(executionDenialSubject(capability, decision.value.denial), principal.role, name);
  }
  if (decision.value.approve !== Confirmation.None && decidedBy === undefined) {
    await recordAudit({ ...entry, decision: AuditDecision.Denied });
    return denied("confirmation", "missing", name);
  }
  if (decidedBy !== undefined) {
    await recordAudit({ ...entry, decision: AuditDecision.Approved });
  }

  const configuration = checkConfiguration(adapter, name, input);
  if (Result.isError(configuration)) {
    await recordAudit({ ...entry, decision: AuditDecision.Failed });
    return { ok: false, error: serializeError(configuration.error) };
  }

  const spec = toolSpecOf(adapter, name);
  const parsed = spec.input.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: { tag: "InvalidInput", message: z.prettifyError(parsed.error) },
    };
  }
  const result = await runToolExecution(adapter, spec, name, parsed.data, ctx);
  if (Result.isError(result)) {
    await recordAudit({ ...entry, decision: AuditDecision.Failed });
    const error = serializeError(result.error);
    return {
      ok: false,
      error: {
        tag: error.tag,
        message: adapter.sanitizeErrorText?.(error.message) ?? error.message,
      },
    };
  }
  await recordAudit({ ...entry, decision: AuditDecision.Executed });
  return result.value;
}

function checkConfiguration<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  name: DomainToolName<R>,
  input: unknown,
): Result<void, UpstreamError> {
  const declared = toolSpecOf(adapter, name).requires ?? [];
  const required = Array.isArray(declared) ? declared : [declared];
  const missing = required.filter((key) => {
    const value = adapter.credentials?.[key];
    return value === undefined || value === "";
  });
  if (missing.length === 0)
    return adapter.configurationError?.(name, input) ?? Result.ok(undefined);
  return Result.err(
    new UpstreamError({
      service: adapter.service,
      status: 401,
      detail: `${missing.join(" and ")} is not configured`,
    }),
  );
}

/** Eve exposes local names in a specialist and qualified names at the root. Bind the name before reading any call. */
function bindTools<R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
  surface: "root" | "specialist",
) {
  type Name = DomainToolName<R>;
  function capability(name: Name) {
    const descriptor = effectiveDescriptor(adapter, name);
    return surface === "root"
      ? { ...descriptor, name: qualifiedName(adapter.domain, name) }
      : descriptor;
  }

  return {
    approvalForTool: (name: Name, ctx: ApprovalContext) =>
      approvalFor(adapter, name, capability(name), ctx),
    approvalResponseForTool: (name: Name, ctx: ApprovalResponseContext) =>
      approvalResponseFor(adapter, capability(name), ctx),
    executeTool: (name: Name, input: unknown, ctx: ToolContext) =>
      executeToolFor(adapter, name, capability(name), providerInput(input), ctx),
  };
}

/** Give each domain one policy for dynamic discovery, approvals, provider calls and auditing. */
export function createDomainRuntime<const R extends DomainToolRegistry>(
  adapter: DomainRuntimeAdapter<R>,
) {
  type Name = DomainToolName<R>;

  const subagentDescriptor = {
    kind: CapabilityKind.Subagent,
    name: adapter.domain,
    minRole: adapter.subagentMinRole ?? UserRole.Organizer,
    risk: RiskLevel.Read,
    confirmation: Confirmation.None,
  } as const satisfies CapabilityDescriptor;

  return {
    ...bindTools(adapter, "specialist"),
    root: bindTools(adapter, "root"),
    tools: adapter.tools,
    descriptorForTool: (name: Name): CapabilityDescriptor => descriptorOf(adapter, name),
    isToolName: (value: string): value is Name => hasToolName(adapter, value),
    subagentDescriptor,
    visibleToolNames: async (
      current: ApprovalContext["session"]["auth"]["current"],
      candidates: readonly string[],
    ): Promise<Name[]> => visibleToolNamesOf(adapter, current, candidates),
  } as const;
}
