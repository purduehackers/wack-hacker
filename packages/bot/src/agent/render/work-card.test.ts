import { expect, test } from "bun:test";

import { renderProjectionSchema, type TaskControl } from "@repo/shared/conversations";
import { stored } from "@repo/shared/json";
import type { RenderIntent, RenderTarget } from "@repo/shared/wire";

import {
  needsWorkCard,
  parseWorkCardCustomId,
  publicFooter,
  renderWorkCard,
  workCardCustomId,
  workCardState,
  workCardTitle,
} from "./work-card.ts";

const intent: RenderIntent = {
  dispatchId: "c9b24619-5475-4e40-aeb0-803eeb06df88",
  continuationKey: "100000000000000001",
  messageId: "100000000000000002",
  sessionId: "session-example",
  eveTurnId: "turn-example",
  revision: 1,
  phase: "streaming",
  text: "Found the event. Checking its images.",
  activity: "",
};
const target: RenderTarget = {
  ...intent,
  channelId: "100000000000000001",
  authChannelId: "100000000000000001",
  requesterUserId: "100000000000000003",
};

const control: TaskControl = {
  capability: "exact-turn-cancel-v1",
  sessionId: intent.sessionId,
  eveTurnId: intent.eveTurnId,
};

test("Stop requires both a matching runtime offer and persisted route capability", () => {
  const card = (extras = {}) => renderWorkCard({ intent, target, title: "Task", ...extras });
  const stop = (value: ReturnType<typeof card>) =>
    value.components[0]?.components.some((button) => button.label === "Stop");
  expect(stop(card())).toBe(false);
  expect(stop(card({ control }))).toBe(false);
  expect(stop(card({ control, canCancel: true }))).toBe(true);
  expect(stop(card({ control: { ...control, capability: "unknown" }, canCancel: true }))).toBe(
    false,
  );
  expect(stop(card({ control: { ...control, eveTurnId: "older-turn" }, canCancel: true }))).toBe(
    false,
  );
  expect(stop(card({ control, canCancel: true, intent: { ...intent, phase: "completed" } }))).toBe(
    false,
  );
});

test("saved stop intent and engine acknowledgement remain distinct from authoritative cancellation", () => {
  const payload = {
    continuationKey: intent.continuationKey,
    dispatchId: intent.dispatchId,
    sessionId: intent.sessionId,
    eveTurnId: intent.eveTurnId,
    renderRevision: intent.revision,
    anchorMessageId: "100000000000000004",
    channelId: target.channelId,
    interactionId: "100000000000000005",
    principal: {
      userId: target.requesterUserId,
      username: "requester",
      nickname: "Requester",
      memberRoles: [],
    },
  };
  const pending: TaskControl = { ...control, request: { payload, status: "pending" } };
  expect(workCardState(intent, pending)).toBe("stop-requested");
  expect(workCardState(intent, { ...control, request: { payload, status: "accepted" } })).toBe(
    "stopping",
  );
  expect(workCardState({ ...intent, phase: "completed" }, pending)).toBe("ready");
  const ended = renderWorkCard({
    intent: { ...intent, phase: "completed" },
    target,
    title: "Task",
    control: { ...control, outcome: "cancelled" },
    canCancel: true,
  });
  expect(ended.text).toContain("Cancelled");
  expect(ended.text).toContain(intent.text);
  expect(ended.text).toContain("Earlier actions still apply");
  expect(ended.components[0]?.components.some((button) => button.label === "Stop")).toBe(false);
});

test("quick answers stay plain; tools, long responses, failures and requests promote", () => {
  expect(needsWorkCard(intent)).toBe(false);
  expect(needsWorkCard({ ...intent, activity: "thinking…" })).toBe(false);
  expect(needsWorkCard({ ...intent, phase: "completed" })).toBe(false);
  expect(needsWorkCard({ ...intent, activity: "calling events_list…" })).toBe(true);
  expect(needsWorkCard({ ...intent, text: "x".repeat(1_501) })).toBe(true);
  expect(needsWorkCard({ ...intent, phase: "failed" })).toBe(true);
  expect(needsWorkCard(intent, "cms: Checking images")).toBe(true);
});

test("existing lifecycle and HITL values determine each supported state", () => {
  const question = {
    requestId: "choose-image",
    recipientUserId: target.requesterUserId,
    prompt: "Which image?",
    kind: "question",
    allowFreeform: true,
  } as const;
  expect(workCardState(intent)).toBe("working");
  expect(workCardState({ ...intent, inputRequests: [question] })).toBe("input");
  expect(
    workCardState({ ...intent, inputRequests: [{ ...question, kind: "tool-approval" }] }),
  ).toBe("approval");
  expect(workCardState({ ...intent, phase: "completed", inputRequests: [question] })).toBe("ready");
  expect(workCardState({ ...intent, phase: "failed", inputRequests: [question] })).toBe("failed");
});

test("a work card preserves useful streaming and removes raw tool and usage clutter", () => {
  const card = renderWorkCard({
    intent: {
      ...intent,
      activity: "calling cms_list_media",
      footer: "`abc123` · 12.0s · 4,100 tokens · 3 tool calls",
    },
    target,
    title: "Update Hack Night",
    progress: "cms: Checking the event's images",
  });
  expect(card.text).toContain("Working");
  expect(card.text).toContain(intent.text);
  expect(card.text).toContain("Checking the event's images");
  expect(card.text).not.toContain("cms_list_media");
  expect(card.text).not.toContain("tokens");
  expect(card.text).not.toContain("cms:");
  expect(card.components[0]?.components.map((button) => button.label)).toEqual(["Details"]);
});

test("long answers have a bounded card and a functional full-result locator", () => {
  const card = renderWorkCard({
    intent: { ...intent, text: "🪿".repeat(6_000) },
    target,
    title: "Research",
  });
  expect(card.text.length).toBeLessThanOrEqual(1_900);
  expect(card.text).toContain("Full result");
  expect(card.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
  expect(card.components[0]?.components[0]?.custom_id).toBe(
    workCardCustomId(intent.dispatchId, 1, "result"),
  );
  expect(parseWorkCardCustomId(card.components[0]?.components[0]?.custom_id ?? "")).toEqual({
    dispatchId: intent.dispatchId,
    revision: 1,
    action: "result",
  });
});

test("terminal cards do not confuse response completion with task success", () => {
  const card = renderWorkCard({
    intent: { ...intent, phase: "completed" },
    target,
    title: "Research",
  });
  expect(card.text).toContain("Response ready");
  expect(card.text).not.toContain("Complete");
  const failed = renderWorkCard({
    intent: {
      ...intent,
      phase: "failed",
      text: "",
      footer: "session ended unexpectedly — reference 123abc",
    },
    target,
    title: "Research",
  });
  expect(failed.text).toContain("Needs attention");
  expect(failed.text).toContain("session ended unexpectedly");
  expect(failed.text).not.toContain("123abc");
});

test("clipped code examples close before the full-result hint without changing the saved result", () => {
  const text = `Here is the code:\n\n\`\`\`ts\n${"const answer = 42;\n".repeat(200)}\`\`\``;
  const card = renderWorkCard({ intent: { ...intent, text }, target, title: "Code" });
  expect(card.text.length).toBeLessThanOrEqual(1_900);
  expect(card.text).toContain("\n```\n\n-# Open Full result");
  expect(card.fullResult).toBe(text);
});

test("recovery and cancellation instructions survive diagnostic filtering", () => {
  expect(
    publicFooter(
      "React ✅ to this message to reset the conversation before retrying, or start a new thread.",
    ),
  ).toContain("React ✅");
  expect(publicFooter("Send the message again to retry.")).toBe("Send the message again to retry.");
  expect(publicFooter("Stopped at your request.")).toBe("Stopped at your request.");
  expect(publicFooter("`abc123` · 12.0s · 10 tokens")).toBeUndefined();
  expect(publicFooter("`abc123` · 12.0s · 10 tokens · 1 root action")).toBeUndefined();
  expect(publicFooter("`abc123` · Alexandria · 12.0s · 4,100 tokens · 3 root actions")).toBe(
    "Alexandria",
  );
  expect(publicFooter("`abc123` · Alexandria")).toBe("Alexandria");
});

test("request titles are bounded and escaped, not interpreted as Markdown", () => {
  const title = workCardTitle(
    JSON.stringify({ content: "**Hello**\n# everybody " + "🪿".repeat(100) }),
  );
  expect(title).toStartWith("\\*\\*Hello\\*\\*");
  expect(title).not.toContain("\n");
  expect(title.length).toBeLessThanOrEqual(120);
  expect(workCardTitle("unreadable")).toBe("Your request");
});

test("malformed, oversized and future-shaped controls are rejected by the locator", () => {
  for (const value of [
    "other:abc",
    `wack-work:${intent.dispatchId}:0:details`,
    `wack-work:${intent.dispatchId}:Infinity:details`,
    `wack-work:${intent.dispatchId}:9007199254740992:details`,
    `wack-work:${intent.dispatchId}:1:retry`,
    `wack-work:${intent.dispatchId}:1:details:extra`,
  ]) {
    expect(parseWorkCardCustomId(value)).toBeUndefined();
  }
});

test("old and promoted projections round-trip without changing lifecycle data", () => {
  expect(
    renderProjectionSchema.safeParse({ overflow: [], appliedRevision: 0 }).data?.workCard,
  ).toBeUndefined();
  const value = {
    overflow: [],
    appliedRevision: 2,
    anchorGeneration: 1,
    workCard: { title: "Research" },
  };
  expect(stored(renderProjectionSchema).safeParse(JSON.stringify(value)).data).toEqual(value);
});

test("Eve 1.29 cancellation keeps partial text and the final warning in the response file", () => {
  const text = "a".repeat(12_000);
  const value = renderWorkCard({
    intent: {
      ...intent,
      text,
      phase: "cancelled",
      activity: "Cancelled. Earlier actions still apply.",
    },
    title: "Task",
    target,
    control,
    canCancel: true,
  });
  expect(value.text).toContain("Cancelled. Earlier actions still apply.");
  expect(value.fullResult).toEqual("Cancelled. Earlier actions still apply.\n\n" + text);
  expect(value.components[0]?.components.some((button) => button.label === "Stop")).toBe(false);
  expect(workCardState({ ...intent, phase: "failed" }, { ...control, outcome: "cancelled" })).toBe(
    "failed",
  );
});

test("the public title excludes scheduled prompts and the status excludes raw identifiers", () => {
  expect(workCardTitle(JSON.stringify({ kind: "scheduled", content: "Private prompt" }))).toBe(
    "Your request",
  );
  for (const progress of ["cms: get_media", "github started", "outreach: loading a skill"]) {
    const value = renderWorkCard({ intent, target, title: "Research", progress });
    expect(value.text).not.toContain(progress);
    expect(value.text).not.toContain("get_media");
  }
});
