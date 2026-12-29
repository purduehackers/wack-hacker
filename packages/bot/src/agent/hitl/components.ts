import { createHash } from "node:crypto";

import { approvalPrompt } from "@repo/shared/approval";
import { sliceText } from "@repo/shared/text";
import type {
  RenderAuthorization,
  RenderInputOption,
  RenderInputRequest,
  RenderIntent,
} from "@repo/shared/wire";
import type {
  APIActionRowComponent,
  APIButtonComponent,
  APIButtonComponentWithCustomId,
  APIComponentInMessageActionRow,
  APIContainerComponent,
  RESTPostAPIChannelMessageJSONBody,
} from "discord.js";
import { ButtonStyle, ComponentType } from "discord.js";
import { z } from "zod";

const MAX_ROWS = 5;

export type HitlLocator =
  | {
      readonly kind: "input";
      readonly dispatchId: string;
      readonly revision: number;
      readonly requestIndex: number;
      readonly action: "freeform" | "modal" | "option" | "select";
      readonly index?: number;
    }
  | {
      readonly kind: "authorization";
      readonly dispatchId: string;
      readonly revision: number;
      readonly authorizationIndex: number;
    };

interface HitlView {
  readonly notice?: string;
  /**
   * Identity of the question being asked, stable across re-renders of it.
   *
   * The renderer posts a new message when this changes rather than editing the
   * previous one, so a turn that asks twice leaves two records instead of one
   * overwritten one.
   */
  readonly key?: string;
  readonly components: NonNullable<RESTPostAPIChannelMessageJSONBody["components"]>;
  /**
   * Users the notice mentions and who should actually be notified.
   *
   * Every render message is posted with mentions suppressed, which is right for
   * streamed assistant prose — it must never ping someone because the model
   * wrote an `@`. An input request is the exception: it names one person and is
   * useless if they are not told.
   */
  readonly mentionUserIds: readonly string[];
}

function inputCustomId(
  dispatchId: string,
  revision: number,
  requestIndex: number,
  action: string,
): string {
  return `eve-hitl:i:${dispatchId}:${revision}:${requestIndex}:${action}`;
}

function authCustomId(dispatchId: string, revision: number, index: number): string {
  return `eve-hitl:a:${dispatchId}:${revision}:${index}`;
}

function optionButtonStyle(option: RenderInputOption): APIButtonComponentWithCustomId["style"] {
  if (option.id === "approve") return ButtonStyle.Success;
  if (option.id === "deny" || option.style === "danger") return ButtonStyle.Danger;
  return option.style === "primary" ? ButtonStyle.Primary : ButtonStyle.Secondary;
}

function inputRows(
  intent: RenderIntent,
  request: RenderInputRequest,
  requestIndex: number,
): APIActionRowComponent<APIComponentInMessageActionRow>[] {
  const rows: APIActionRowComponent<APIComponentInMessageActionRow>[] = [];
  const entries = request.options ?? [];
  const freeform = request.kind === "question" && (request.allowFreeform || entries.length === 0);
  const useButtons = request.display !== "select" && entries.length > 0 && entries.length <= 5;

  if (useButtons) {
    rows.push({
      type: ComponentType.ActionRow,
      components: entries.map((choice, optionIndex) => ({
        type: ComponentType.Button,
        custom_id: inputCustomId(
          intent.dispatchId,
          intent.revision,
          requestIndex,
          `o${optionIndex}`,
        ),
        label: sliceText(choice.label, 80),
        style: optionButtonStyle(choice),
      })),
    });
  } else {
    const maxOptionRows = freeform ? MAX_ROWS - 1 : MAX_ROWS;
    for (let offset = 0; offset < entries.length && rows.length < maxOptionRows; offset += 25) {
      const chunk = entries.slice(offset, offset + 25);
      rows.push({
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.StringSelect,
            custom_id: inputCustomId(
              intent.dispatchId,
              intent.revision,
              requestIndex,
              `s${offset}`,
            ),
            placeholder: sliceText(request.prompt.replace(/\s+/gu, " "), 150),
            min_values: 1,
            max_values: 1,
            options: chunk.map((choice, chunkIndex) => ({
              label: sliceText(choice.label, 100),
              value: `o${offset + chunkIndex}`,
              ...(choice.description === undefined || choice.description === ""
                ? {}
                : { description: sliceText(choice.description, 100) }),
            })),
          },
        ],
      });
    }
  }

  if (freeform && rows.length < MAX_ROWS) {
    rows.push({
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          custom_id: inputCustomId(intent.dispatchId, intent.revision, requestIndex, "f"),
          label: entries.length === 0 ? "Answer" : "Type another answer",
          style: ButtonStyle.Primary,
        },
      ],
    });
  }
  return rows;
}

export function approvalKey(id: string): string {
  return "approval:" + createHash("sha256").update(id).digest("base64url");
}

/** Old deployments keep their sessions. Interpret their redacted previews without exposing JSON. */
export function permissionText(request: RenderInputRequest) {
  if (!request.toolName || !/^Approve (?:[^?\n]+)\?$/iu.test(request.prompt.trim()))
    return request.prompt;
  return approvalPrompt(request.toolName, request.inputPreview);
}

function approvalCard(intent: RenderIntent, request: RenderInputRequest): APIContainerComponent {
  const options = request.options ?? [];
  const buttons: APIButtonComponentWithCustomId[] = [];
  for (const id of ["deny", "approve"]) {
    const index = options.findIndex((entry) => entry.id === id);
    if (index === -1) throw new Error("Approval is missing its decision options");
    buttons.push({
      type: ComponentType.Button,
      custom_id: inputCustomId(intent.dispatchId, intent.revision, 0, `o${index}`),
      style: id === "deny" ? ButtonStyle.Secondary : ButtonStyle.Success,
      label: id === "deny" ? "Cancel" : "Approve",
    });
  }
  const lines = permissionText(request).split("\n").filter(Boolean);
  if (request.approvalMode === "second-party")
    lines.push(`-# Requires a different ${request.approverMinRole ?? "organizer"}.`);
  return {
    type: ComponentType.Container,
    components: [
      ...lines.map((content) => ({ type: ComponentType.TextDisplay as const, content })),
      { type: ComponentType.ActionRow, components: buttons },
    ],
  };
}

export function approvalReceipt(receipt?: {
  readonly prompt: string;
  readonly approved: boolean;
  readonly userId: string;
}): APIContainerComponent {
  if (receipt === undefined)
    return {
      type: ComponentType.Container,
      components: [{ type: ComponentType.TextDisplay, content: "Approval closed" }],
    };
  const action = (receipt.prompt.split("\n")[0] ?? "")
    .replace(/^Allow Wack Hacker to /u, "")
    .replace(/\?$/u, "")
    .replace(/^[a-z]/u, (first) => first.toUpperCase());
  return {
    type: ComponentType.Container,
    accent_color: receipt.approved ? 0x248046 : 0xda373c,
    components: [
      {
        type: ComponentType.TextDisplay,
        content: `${action} · ${receipt.approved ? "Approved" : "Cancelled"} by <@${receipt.userId}>`,
      },
    ],
  };
}

function publicInputNotice(request: RenderInputRequest): string {
  const question = sliceText(request.prompt, 800)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `<@${request.recipientUserId}>, I need your input.\n${question}`;
}

function authorizationName(authorization: RenderAuthorization): string {
  return authorization.displayName ?? authorization.name;
}

export function renderHitl(intent: RenderIntent): HitlView {
  const request = intent.inputRequests?.[0];
  const authorizations = intent.authorizations ?? [];
  const notices: string[] = [];
  const rows: APIActionRowComponent<APIComponentInMessageActionRow>[] = [];
  const mentionUserIds: string[] = [];

  if (request !== undefined && request.kind !== "tool-approval") {
    mentionUserIds.push(request.recipientUserId);
    notices.push(publicInputNotice(request));
    rows.push(...inputRows(intent, request, 0));
  }

  for (const [index, authorization] of authorizations.entries()) {
    if (rows.length >= MAX_ROWS) break;
    notices.push(
      `**Authorization required for <@${authorization.recipientUserId}>**\nConnect ${authorizationName(authorization)} to continue.`,
    );
    const current = rows.at(-1);
    const button: APIButtonComponent = {
      type: ComponentType.Button,
      custom_id: authCustomId(intent.dispatchId, intent.revision, index),
      label: sliceText(`Connect ${authorizationName(authorization)}`, 80),
      style: ButtonStyle.Primary,
    };
    if (
      current !== undefined &&
      current.components.length < 5 &&
      current.components.every((component) => component.type === ComponentType.Button)
    ) {
      rows[rows.length - 1] = {
        type: ComponentType.ActionRow,
        components: [...current.components, button],
      };
    } else {
      rows.push({ type: ComponentType.ActionRow, components: [button] });
    }
  }

  if (request?.kind === "tool-approval") {
    return {
      key: approvalKey(request.requestId),
      components: [
        approvalCard(intent, request),
        ...notices.map((content) => ({ type: ComponentType.TextDisplay as const, content })),
        ...rows,
      ],
      mentionUserIds: [],
    };
  }

  // Authorizations have no request id of their own, so they are keyed by what
  // they are asking to connect — which is what changes when the ask changes.
  const key =
    request?.requestId ??
    (authorizations.length === 0
      ? undefined
      : `auth:${authorizations.map((entry) => entry.name).join(",")}`);

  return {
    ...(notices.length === 0 ? {} : { notice: notices.join("\n\n") }),
    ...(key === undefined ? {} : { key: sliceText(key, 128) }),
    components: rows,
    mentionUserIds,
  };
}

/**
 * The same schema the wire contract declares `dispatchId` with, so a custom id
 * this bot minted is never rejected by a stricter local copy of the format.
 */
const dispatchId = z.uuid();

function isDispatchId(value: string | undefined): value is string {
  return dispatchId.safeParse(value).success;
}

function parseInputCustomId(customId: string): HitlLocator | undefined {
  const parts = customId.split(":");
  if (parts.length !== 6 || parts[0] !== "eve-hitl" || parts[1] !== "i") return undefined;
  const revision = Number(parts[3]);
  const requestIndex = Number(parts[4]);
  const encoded = parts[5];
  if (!isDispatchId(parts[2]) || !Number.isSafeInteger(revision) || revision < 1) return undefined;
  if (!Number.isSafeInteger(requestIndex) || requestIndex < 0) return undefined;

  if (encoded === "f" || encoded === "m") {
    return {
      kind: "input",
      dispatchId: parts[2],
      revision,
      requestIndex,
      action: encoded === "f" ? "freeform" : "modal",
    };
  }
  const match = /^([os])(\d+)$/u.exec(encoded ?? "");
  if (match === null) return undefined;
  const index = Number(match[2]);
  if (!Number.isSafeInteger(index) || index < 0) return undefined;
  return {
    kind: "input",
    dispatchId: parts[2],
    revision,
    requestIndex,
    action: match[1] === "o" ? "option" : "select",
    index,
  };
}

export function parseLocator(customId: string): HitlLocator | undefined {
  return parseInputCustomId(customId) ?? parseAuthorizationCustomId(customId);
}

function parseAuthorizationCustomId(customId: string): HitlLocator | undefined {
  const parts = customId.split(":");
  if (parts.length !== 5 || parts[0] !== "eve-hitl" || parts[1] !== "a") return undefined;
  const revision = Number(parts[3]);
  const authorizationIndex = Number(parts[4]);
  if (!isDispatchId(parts[2]) || !Number.isSafeInteger(revision) || revision < 1) return undefined;
  if (!Number.isSafeInteger(authorizationIndex) || authorizationIndex < 0) return undefined;
  return {
    kind: "authorization",
    dispatchId: parts[2],
    revision,
    authorizationIndex,
  };
}

export function modalCustomId(locator: Extract<HitlLocator, { readonly kind: "input" }>): string {
  return inputCustomId(locator.dispatchId, locator.revision, locator.requestIndex, "m");
}
