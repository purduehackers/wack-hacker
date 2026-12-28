/** @fileoverview Present the latest saved Discord turn without exposing raw tool activity in the channel. */

import type { TaskControl } from "@repo/shared/conversations";
import { stored } from "@repo/shared/json";
import { sliceText } from "@repo/shared/text";
import type { RenderIntent, RenderTarget } from "@repo/shared/wire";
import { ButtonStyle, ComponentType, escapeMarkdown } from "discord.js";
import type { APIActionRowComponent, APIButtonComponentWithCustomId } from "discord.js";
import { z } from "zod";

const CARD_LIMIT = 1_900;
const LONG_ANSWER = 1_500;
const FULL_RESULT_NOTE = "-# Open Full result to read the complete response.";
const requestContent = stored(
  z.object({ kind: z.enum(["mention", "followup"]).optional(), content: z.string() }),
);

export type WorkCardState =
  | "working"
  | "input"
  | "approval"
  | "connection"
  | "failed"
  | "ready"
  | "stop-requested"
  | "stopping"
  | "cancelled";

/** Only matched controls may supplement an authored turn outcome. */
export function workCardState(intent: RenderIntent, control?: TaskControl): WorkCardState {
  const matching =
    control?.sessionId === intent.sessionId && control.eveTurnId === intent.eveTurnId;
  if (intent.phase === "failed") return "failed";
  if (intent.phase === "cancelled" || (matching && control.outcome === "cancelled"))
    return "cancelled";
  if (intent.phase === "completed") return "ready";
  if (matching && control.request?.status === "accepted") return "stopping";
  if (matching && control.request?.status === "pending") return "stop-requested";
  const request = intent.inputRequests?.[0];
  if (request !== undefined) return request.kind === "tool-approval" ? "approval" : "input";
  if ((intent.authorizations?.length ?? 0) > 0) return "connection";
  return "working";
}

const STATUS = {
  working: "Working",
  input: "Your input is needed",
  approval: "Approval is needed",
  connection: "Connection is needed",
  failed: "Needs attention",
  // An answer can describe a failed operation even when the turn finished normally.
  ready: "Response ready",
  "stop-requested": "Stop requested",
  stopping: "Stopping",
  cancelled: "Cancelled",
} satisfies Record<WorkCardState, string>;

/** Keep the private Details view consistent with the public status. */
export function workCardStatus(intent: RenderIntent, control?: TaskControl): string {
  return STATUS[workCardState(intent, control)];
}

/** Attach only the answer, confirmed cancellation and recovery instructions to a result file. */
export function publicResult(intent: RenderIntent, control?: TaskControl): string {
  const cancelled = workCardState(intent, control) === "cancelled";
  return [
    cancelled ? "Cancelled. Earlier actions still apply." : "",
    intent.text,
    publicFooter(intent.footer),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Leave a short answer alone unless the turn needs action or includes delegated work. */
export function needsWorkCard(intent: RenderIntent, progress?: string): boolean {
  return (
    workCardState(intent) !== (intent.phase === "completed" ? "ready" : "working") ||
    publicResult(intent).length > LONG_ANSWER ||
    (intent.activity !== "" && !/^(?:thinking|working|typing)[.\s…]*$/iu.test(intent.activity)) ||
    (progress !== undefined && progress !== "")
  );
}

/** Store the escaped title once so later answers cannot change the task's identity. */
export function workCardTitle(deliveryRaw?: string): string {
  const content = requestContent.safeParse(deliveryRaw).data?.content ?? "";
  const title = escapeMarkdown(content.replace(/\s+/gu, " ").trim());
  return sliceText(title === "" ? "Your request" : title, 120);
}

/** Keep recovery instructions and source attribution. Counters stay in the private view. */
export function publicFooter(footer?: string): string | undefined {
  const recovery = footer
    ?.replace(
      /^`[^`]+`(?: · (Alexandria))?(?: · (?:[\d,.]+s|[\d,]+ tokens|[\d,]+ tool calls?|[\d,]+ root actions?))*$/u,
      "$1",
    )
    .replace(/ — reference [\w-]+$/iu, "");
  return recovery || undefined;
}

function progressText(progress = ""): string {
  const narration = progress.replace(/^[\w-]+:\s*/u, "").trim();
  if (/^(?:calling|delegating to|asking|loading|task)\b|^[\w.-]+(?: started)?$/iu.test(narration))
    return "";
  return sliceText(narration, 200);
}

function idleText(state: WorkCardState): string {
  switch (state) {
    case "input":
    case "approval":
    case "connection":
      return "Use the request below to continue.";
    case "failed":
      return "I couldn't finish this turn. Open Details for context before retrying.";
    case "ready":
      return "This turn has ended.";
    case "working":
      return "Working on your request…";
    case "stop-requested":
      return "Your stop request is saved. Waiting for the agent to acknowledge it.";
    case "stopping":
      return "The agent accepted the stop request. Waiting for the task to end.";
    case "cancelled":
      return "Cancelled. Earlier actions still apply.";
  }
}

/** A button names a single dispatch and revision. Authorization happens on click. */
export function workCardCustomId(
  dispatchId: string,
  revision: number,
  action: "details" | "result" | "stop",
): string {
  return `wack-work:${dispatchId}:${revision}:${action}`;
}

/** Keep a clipped fenced example from swallowing the full-result hint. */
function clippedPreview(content: string): string {
  const prefix = sliceText(content, CARD_LIMIT - FULL_RESULT_NOTE.length - 6);
  const open = (prefix.match(/^\s*```/gmu)?.length ?? 0) % 2 === 1;
  return `${prefix}${open ? "\n```" : ""}\n\n${FULL_RESULT_NOTE}`;
}

const locatorSchema = z
  .tuple([
    z.literal("wack-work"),
    z.uuid(),
    z
      .string()
      .regex(/^[1-9]\d{0,15}$/u)
      .transform(Number)
      .pipe(z.int().positive()),
    z.enum(["details", "result", "stop"]),
  ])
  .transform(([, dispatchId, revision, action]) => ({ dispatchId, revision, action }));

/** Reject extra fields and noncanonical revisions before looking up the dispatch. */
export function parseWorkCardCustomId(customId: string) {
  return locatorSchema.safeParse(customId.split(":")).data;
}

/** Public text and private result controls share the same answer and revision. */
export function renderWorkCard(input: {
  readonly intent: RenderIntent;
  readonly target: RenderTarget;
  readonly title: string;
  readonly progress?: string | undefined;
  readonly control?: TaskControl | undefined;
  readonly canCancel?: boolean;
}) {
  const { intent, target, title } = input;
  const state = workCardState(intent, input.control);
  const header = `### ${title}\n-# ${STATUS[state]} · Requested by <@${target.requesterUserId}>`;
  const progress = intent.phase === "streaming" ? progressText(input.progress) : undefined;
  const result = publicResult(intent, input.control);
  const body = [progress, result].filter(Boolean).join("\n\n") || idleText(state);
  const full = `${header}\n\n${body}`;
  const clipped = full.length > CARD_LIMIT;
  const text = clipped ? clippedPreview(full) : full;
  const buttons: APIButtonComponentWithCustomId[] = [];
  if (clipped) {
    buttons.push({
      type: ComponentType.Button,
      style: ButtonStyle.Primary,
      custom_id: workCardCustomId(intent.dispatchId, intent.revision, "result"),
      label: "Full result",
    });
  }
  buttons.push({
    type: ComponentType.Button,
    style: ButtonStyle.Secondary,
    custom_id: workCardCustomId(intent.dispatchId, intent.revision, "details"),
    label: "Details",
  });
  if (
    input.canCancel &&
    intent.phase === "streaming" &&
    input.control?.capability === "exact-turn-cancel-v1" &&
    input.control.sessionId === intent.sessionId &&
    input.control.eveTurnId === intent.eveTurnId &&
    input.control.outcome === undefined &&
    input.control.request === undefined
  ) {
    buttons.push({
      type: ComponentType.Button,
      style: ButtonStyle.Danger,
      custom_id: workCardCustomId(intent.dispatchId, intent.revision, "stop"),
      label: "Stop",
    });
  }
  const components: APIActionRowComponent<APIButtonComponentWithCustomId>[] = [
    { type: ComponentType.ActionRow, components: buttons },
  ];
  return {
    text,
    components,
    fullText: full,
    fullResult: clipped ? result : undefined,
  };
}
