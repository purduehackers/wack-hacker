import { describe, expect, test } from "bun:test";

import type { RenderIntent, RenderInputRequest } from "@repo/shared/wire";
import { ButtonStyle, ComponentType, ContainerBuilder } from "discord.js";

import { approvalReceipt, parseLocator, renderHitl } from "./components.ts";

const request: RenderInputRequest = {
  kind: "tool-approval",
  prompt: "Allow Wack Hacker to publish **Hack Night 7.8**?\n-# It starts at **8 PM**.",
  recipientUserId: "1300000000000000001",
  requestId: "request-1",
  toolName: "publish_event",
  inputPreview: "sensitive legacy arguments",
  options: [
    { id: "approve", label: "Approve" },
    { id: "deny", label: "Deny" },
  ],
};

const intent: RenderIntent = {
  dispatchId: "062613b9-e0cc-46dc-a0bb-04845fc07b9f",
  revision: 5,
  phase: "streaming",
  text: "",
  activity: "",
  messageId: "1300000000000000002",
  continuationKey: "1300000000000000003",
  sessionId: "session",
  eveTurnId: "turn",
  inputRequests: [request],
};

describe("Discord permissions", () => {
  test("cancel first without swapping the original Eve indexes", () => {
    const view = renderHitl(intent);
    const card = view.components[0];
    if (card?.type !== ComponentType.Container) return expect.unreachable("no approval card");
    expect(new ContainerBuilder(card).toJSON().components).toHaveLength(3);
    expect(card.components.slice(0, 2)).toEqual(
      request.prompt.split("\n").map((content) => ({ type: ComponentType.TextDisplay, content })),
    );
    const row = card.components.at(-1);
    if (row?.type !== ComponentType.ActionRow) return expect.unreachable("no decisions");
    const buttons = row.components.map((component) => {
      if (component.type !== ComponentType.Button || !("custom_id" in component))
        return expect.unreachable("not a decision button");
      return [component.label, component.style, parseLocator(component.custom_id).unwrap()];
    });
    const locator = {
      kind: "input",
      dispatchId: intent.dispatchId,
      revision: 5,
      requestIndex: 0,
      action: "option",
    } as const;
    expect(buttons).toEqual([
      ["Cancel", ButtonStyle.Secondary, { ...locator, index: 1 }],
      ["Approve", ButtonStyle.Success, { ...locator, index: 0 }],
    ]);
    expect(view.mentionUserIds).toEqual([]);
    expect(JSON.stringify(view)).not.toContain("sensitive");
    expect(JSON.stringify(view)).not.toContain("publish_event");
  });
  test("a second approver sees the required tier and the receipt credits the clicker", () => {
    const view = renderHitl({
      ...intent,
      inputRequests: [{ ...request, approvalMode: "second-party", approverMinRole: "admin" }],
    });
    expect(JSON.stringify(view)).toContain("different admin");
    const userId = "1300000000000000004";
    for (const approved of [true, false]) {
      const card = approvalReceipt({ approved, userId, prompt: request.prompt });
      expect(card.accent_color).toBe(approved ? 0x248046 : 0xda373c);
      expect(card.components).toEqual([
        {
          type: ComponentType.TextDisplay,
          content: `Publish **Hack Night 7.8** · ${approved ? "Approved" : "Cancelled"} by <@${userId}>`,
        },
      ]);
    }
  });
  test("questions still direct a mention and take a freeform answer", () => {
    const question: RenderInputRequest = {
      kind: "question",
      prompt: "Which night?",
      requestId: "question",
      recipientUserId: request.recipientUserId,
    };
    const view = renderHitl({ ...intent, inputRequests: [question] });
    expect(view.mentionUserIds).toEqual([request.recipientUserId]);
    expect(view.notice).toContain("Which night?");
    expect(view.components[0]?.type).toBe(ComponentType.ActionRow);
  });
});

test("a pinned session supplies a scheduled action and a Discord-local date without exposing raw input", () => {
  const legacy = {
    ...request,
    toolName: "schedule_task",
    prompt: "Approve Schedule task?",
    inputPreview: JSON.stringify({
      description: "Send a reminder",
      prompt: "hidden execution prompt",
      schedule: { type: "once", runAt: "2027-01-01T00:00:00Z" },
    }),
  };
  const view = renderHitl({ ...intent, inputRequests: [legacy] });
  const card = view.components[0];
  if (card?.type !== ComponentType.Container) return expect.unreachable("Missing approval card");
  expect(card.components.slice(0, 2)).toEqual([
    { type: ComponentType.TextDisplay, content: "Allow Wack Hacker to send a **reminder** here?" },
    { type: ComponentType.TextDisplay, content: "-# Runs once on <t:1798761600:f>." },
  ]);
  expect(JSON.stringify(card)).not.toContain("hidden execution prompt");
});

test("generic legacy confirmations name the target without exposing other input or changing the approved action", () => {
  const legacy = {
    ...request,
    toolName: "github__delete_branch",
    prompt: "Approve Delete branch?",
    inputPreview: JSON.stringify({ name: "old-preview", token: "secret" }),
  };
  const card = renderHitl({ ...intent, inputRequests: [legacy] }).components[0];
  if (card?.type !== ComponentType.Container) return expect.unreachable("Missing approval card");
  expect(card.components[0]).toEqual({
    type: ComponentType.TextDisplay,
    content: "Allow Wack Hacker to delete branch **old-preview**?",
  });
  expect(JSON.stringify(card)).not.toContain("secret");
});
