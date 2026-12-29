/**
 * @fileoverview Discord controls for pending input and authorization requests.
 * Each control identifies the exact render revision that supplied its choices.
 */

import { createHash } from "node:crypto";

import { approvalPrompt } from "@repo/shared/approval";
import { InvalidInput } from "@repo/shared/errors";
import { sliceText } from "@repo/shared/text";
import type {
  RenderAuthorization,
  RenderInputOption,
  RenderInputRequest,
  RenderIntent,
} from "@repo/shared/wire";
import { Result } from "better-result";
import type {
  APIContainerComponent,
  APIActionRowComponent,
  APIButtonComponent,
  APIButtonComponentWithCustomId,
  APIComponentInMessageActionRow,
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
  readonly notice: string | undefined;
  /** The renderer posts a fresh message when the question changes. */
  readonly key: string | undefined;
  readonly components: (
    | APIContainerComponent
    | APIActionRowComponent<APIComponentInMessageActionRow>
  )[];
  /** Only an explicit request recipient may receive a Discord ping. */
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
            options: chunk.map((choice, chunkIndex) => {
              const option = {
                label: sliceText(choice.label, 100),
                value: `o${offset + chunkIndex}`,
              };
              return choice.description
                ? { ...option, description: sliceText(choice.description, 100) }
                : option;
            }),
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

/** Keep long request IDs within the stored control key limit. */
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
    if (index === -1) continue;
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

/** Leave the accepted decision visible when Discord removes the buttons. */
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

/** Lead with the recipient, quote the question, then show any tool details. */
function publicInputNotice(request: RenderInputRequest): string {
  const approving = request.kind === "tool-approval";
  const promptLength = approving ? 300 : 800;
  const lead =
    request.approvalMode === "second-party"
      ? `A different ${request.approverMinRole ?? "organizer"} needs to approve this.`
      : `<@${request.recipientUserId}>, I need your ${approving ? "approval" : "input"}.`;

  const sections = [
    lead,
    sliceText(request.prompt, promptLength)
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n"),
  ];
  if (request.toolName !== undefined) {
    const tool = sliceText(request.toolName.replaceAll("`", ""), 100);
    sections.push(`-# about to run \`${tool}\``);
  }
  if (request.inputPreview !== undefined) {
    sections.push(`\`\`\`json\n${sliceText(request.inputPreview, 350)}\n\`\`\``);
  }
  return sections.join("\n");
}

function authorizationName(authorization: RenderAuthorization): string {
  return authorization.displayName ?? authorization.name;
}

/** Fit the active question and authorization buttons into Discord's five rows. */
export function renderHitl(intent: RenderIntent): HitlView {
  const request = intent.inputRequests?.[0];
  const authorizations = intent.authorizations ?? [];
  const notices: string[] = [];
  const rows: APIActionRowComponent<APIComponentInMessageActionRow>[] = [];
  const mentionUserIds: string[] = [];

  const card =
    request?.kind === "tool-approval" &&
    ["approve", "deny"].every((id) => request.options?.some((o) => o.id === id));
  if (request !== undefined && !card) {
    // A second-party approval can come from anyone who holds the required role.
    if (request.approvalMode !== "second-party") mentionUserIds.push(request.recipientUserId);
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

  if (card && request) {
    return {
      key: approvalKey(request.requestId),
      components: [approvalCard(intent, request), ...rows],
      notice: undefined,
      mentionUserIds: [],
    };
  }

  // Keep the same message while the set of requested connections stays the same.
  const key =
    request?.requestId ??
    (authorizations.length === 0
      ? undefined
      : `auth:${authorizations.map((entry) => entry.name).join(",")}`);

  return {
    notice: notices.length === 0 ? undefined : notices.join("\n\n"),
    key: key === undefined ? undefined : sliceText(key, 128),
    components: rows,
    mentionUserIds,
  };
}

const unsigned = z.string().regex(/^\d+$/u).transform(Number).pipe(z.int().nonnegative());
const revisionNumber = unsigned.refine((value) => value > 0);
const control = z.union([
  z.tuple([z.literal("eve-hitl"), z.literal("a"), z.uuid(), revisionNumber, unsigned]),
  z.tuple([z.literal("eve-hitl"), z.literal("i"), z.uuid(), revisionNumber, unsigned, z.string()]),
]);

/** Validate the dispatch, revision and indices before looking up a request. */
export function parseLocator(customId: string): Result<HitlLocator, InvalidInput> {
  const parsed = control.safeParse(customId.split(":"));
  if (!parsed.success) {
    return Result.err(
      new InvalidInput({ subject: "agent control", issues: ["invalid dispatch or revision"] }),
    );
  }
  const [, kind, dispatchId, revision, requestIndex, encoded] = parsed.data;
  if (kind === "a") {
    return Result.ok({
      kind: "authorization",
      dispatchId,
      revision,
      authorizationIndex: requestIndex,
    });
  }
  if (encoded === "f" || encoded === "m") {
    return Result.ok({
      kind: "input",
      dispatchId,
      revision,
      requestIndex,
      action: encoded === "f" ? "freeform" : "modal",
    });
  }
  const index = unsigned.safeParse(encoded.slice(1));
  if (!index.success || (encoded[0] !== "o" && encoded[0] !== "s")) {
    return Result.err(
      new InvalidInput({ subject: "agent control", issues: ["invalid option or select index"] }),
    );
  }
  return Result.ok({
    kind: "input",
    dispatchId,
    revision,
    requestIndex,
    action: encoded[0] === "o" ? "option" : "select",
    index: index.data,
  });
}

/** Retain the question and its revision when the user opens a text modal. */
export function modalCustomId(locator: Extract<HitlLocator, { readonly kind: "input" }>): string {
  return inputCustomId(locator.dispatchId, locator.revision, locator.requestIndex, "m");
}
