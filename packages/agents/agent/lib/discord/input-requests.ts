/** @fileoverview Discord controls need the original approval policy and a redacted preview of the tool input. */

import { InvalidInput, type Transient, Unauthenticated } from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import { sliceText } from "@repo/shared/text";
import type { RenderInputOption, RenderInputRequest } from "@repo/shared/wire";
import {
  call,
  type InteractionOpenedData,
  type InteractionOption,
  type SessionView,
} from "eve/events";
import { z } from "zod";

import type { ApprovalPolicyStore } from "../policy/approval-record.ts";
import { isString, type JsonObject, type JsonValue } from "../serialization.ts";
import type { DiscordChannelState } from "./state.ts";

const SENSITIVE_INPUT_KEY = /secret|token|password|credential|api_key|auth|^value$/iu;

function isJsonObject(value: JsonValue): value is JsonObject {
  return z.util.isObject(value) && !Array.isArray(value);
}

function visiblePrompt(value: string): string {
  const prompt = sliceText(value.trim(), 2_000);
  return prompt === "" ? "Input required." : prompt;
}

function redactInput(value: JsonValue, depth = 0): JsonValue {
  if (depth >= 6) return "[truncated]";
  if (isString(value)) return sliceText(value, 500);
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactInput(item, depth + 1));
  if (!isJsonObject(value)) return value;

  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 30)
      .map(([key, item]) => [
        sliceText(key, 128),
        SENSITIVE_INPUT_KEY.test(key) ? "[redacted]" : redactInput(item, depth + 1),
      ]),
  );
}

function renderOption(option: InteractionOption): RenderInputOption {
  const rendered: RenderInputOption = {
    id: option.id,
    label: sliceText(visiblePrompt(option.label), 256),
  };
  if (option.description !== undefined) rendered.description = sliceText(option.description, 1_000);
  if (option.style !== undefined) rendered.style = option.style;
  return rendered;
}

interface ApplyInputRequestsDeps {
  readonly state: Pick<
    DiscordChannelState,
    "answeredInputRequestIds" | "pendingInputRequestIds" | "renderInputRequests"
  >;
  readonly requests: readonly InteractionOpenedData[];
  readonly view: SessionView;
  readonly userId: string | undefined;
  readonly sessionId: string;
  readonly approvalPolicies: Pick<ApprovalPolicyStore, "read">;
}

type RequestFailure = InvalidInput | Transient | Unauthenticated;

async function renderRequest(
  data: InteractionOpenedData,
  userId: string,
  deps: ApplyInputRequestsDeps,
): Promise<Result<RenderInputRequest, RequestFailure>> {
  const { interactionId, request, origin, subject } = data;
  const rendered: RenderInputRequest = {
    requestId: interactionId,
    recipientUserId: userId,
    prompt: visiblePrompt(request.prompt),
    kind:
      request.kind === "approval"
        ? "tool-approval"
        : request.kind === "budget"
          ? "session-limit"
          : "question",
  };
  if (request.display !== undefined) rendered.display = request.display;
  if (request.allowFreeform !== undefined) rendered.allowFreeform = request.allowFreeform;
  if (request.options !== undefined) {
    rendered.options = request.options
      .filter(({ id }) => id.length > 0 && id.length <= 512)
      .slice(0, 100)
      .map(renderOption);
  }
  if (request.kind !== "approval") return Result.ok(rendered);

  // For relayed approvals the parent call only delegates. The child owns the policy.
  const action =
    origin !== undefined
      ? origin.call
      : "callId" in subject
        ? call(deps.view, subject.callId)
        : undefined;
  if (action === undefined) {
    return Result.err(
      new InvalidInput({ subject: "tool approval", issues: ["Missing approval call"] }),
    );
  }
  const policy = await deps.approvalPolicies.read(
    origin?.sessionId ?? deps.sessionId,
    action.callId,
  );
  if (Result.isError(policy)) return Result.err(policy.error);
  // Only second-party approvals have records. Self-approvals use the authenticated recipient.
  if (policy.value !== undefined) {
    if (policy.value.requesterUserId !== userId || policy.value.tool !== action.name) {
      return Result.err(
        new InvalidInput({
          subject: "tool approval",
          issues: ["Approval policy does not match the requester and tool"],
        }),
      );
    }
    rendered.approvalMode = policy.value.mode;
    rendered.approverMinRole = policy.value.minApproverRole;
  }
  rendered.toolName = sliceText(action.name, 256);
  if (action.input !== undefined) {
    const preview = JSON.stringify(redactInput(action.input), undefined, 2);
    if (preview !== "{}")
      rendered.inputPreview = sliceText(preview.replaceAll("```", "` ` `"), 2_000);
  }
  return Result.ok(rendered);
}

/** Resolve the entire batch before changing channel state so retries retain the previous controls. */
export async function applyInputRequests(
  deps: ApplyInputRequestsDeps,
): Promise<Result<void, RequestFailure>> {
  const { state, userId } = deps;
  if (userId === undefined) {
    return Result.err(
      new Unauthenticated({ reason: "input request has no authenticated recipient" }),
    );
  }
  const answered = new Set(state.answeredInputRequestIds);
  const results = await Promise.all(
    deps.requests
      .filter(
        ({ interactionId, request }) =>
          request.kind !== "sign-in" &&
          !answered.has(interactionId) &&
          interactionId.length > 0 &&
          interactionId.length <= 512,
      )
      .map((data) => renderRequest(data, userId, deps)),
  );
  const byId = new Map(state.renderInputRequests.map((request) => [request.requestId, request]));
  for (const candidate of results) {
    if (Result.isError(candidate)) return Result.err(candidate.error);
    byId.set(candidate.value.requestId, candidate.value);
  }
  // Eve emits one event per interaction. A later approval must precede an earlier question.
  state.renderInputRequests = [...byId.values()].sort(
    (left, right) => Number(left.kind === "question") - Number(right.kind === "question"),
  );
  state.pendingInputRequestIds = [
    ...new Set([
      ...state.renderInputRequests.map(({ requestId }) => requestId),
      ...state.pendingInputRequestIds,
    ]),
  ];
  return Result.ok(undefined);
}
