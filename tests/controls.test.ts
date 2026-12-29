import { expect, test } from "bun:test";

import { control, status } from "../gateway/controls.ts";
import type { Progress } from "../shared/progress.ts";

const cases: [string, ReturnType<typeof control>][] = [
  ["cancel", "stop"],
  ["stop it!", "stop"],
  ["wait, don't publish!", "stop"],
  ["please don’t send the email yet", "stop"],
  ["do not post that", "stop"],
  ["don't publish anything yet", "stop"],
  ["cancel my request", "stop"],
  ["actually use last year", "amend"],
  ["actually this year only", "amend"],
  ["status and only use spring", "amend"],
  ["last year only", "amend"],
  ["Actually, only use last year.", "amend"],
  ["Narrow the search to last year.", "amend"],
  ["status", "status"],
  ["how’s it going?", "status"],
  ["what did you find?", "status"],
  ["any progress?", "status"],
  ["Actually, any updates?", "status"],
  ["did the email send?", "status"],
  ["Did the email go out?", "status"],
  ["Were the roles assigned?", "status"],
  ["Was the action approved?", "status"],
  ["Did you save the decision?", "status"],
  ["Did you apply my correction?", "status"],
  ["Was my latest change applied?", "status"],
  ["Are you still working?", "status"],
  ["Are you finished?", "status"],
  ["Where are we?", "status"],
  ["yes", "protected"],
  ["OK, go ahead.", "protected"],
  ["actually send it", "protected"],
  ["approve the earlier post", "protected"],
  ["reset", "protected"],
  ["reconnect", "protected"],
  ["also research PCBs", "other"],
  ["Actually my receipt printer works now!", "other"],
  ["no thread, just tell me here", "other"],
  ["update the website", "other"],
  ["did Alex say stop?", "other"],
  ["Sam says ‘don’t publish’", "other"],
  ["> stop", "other"],
  ["how do I stop the printer?", "other"],
  ["stop motion workshop idea?", "other"],
];

for (const [input, outcome] of cases)
  test("follow-up / " + input, () => expect(control(input)).toBe(outcome));

const at = 1_800_000_000_000;
const task = {
  source: "secret source",
  thread: "secret thread",
  owner: "secret owner",
  objective: "secret budget @everyone",
  organizer: true,
  at,
};
const progress: Progress = {
  revision: 42,
  blocked: false,
  changes: 1,
  updatedAt: at + 8000,
  milestones: [
    { activity: "cms", state: "confirmed", at },
    { activity: "discord", state: "failed", at },
    { activity: "workspace", state: "confirmed", at },
    { activity: "tool", state: "unknown", at },
  ],
};
const active = { ...task, turn: "secret turn", progress };

test("a stale confirmation, cancellation and retry never authorize an action in chat", () => {
  expect(["yes", "cancel", "try again", "approve", "yes, send it"].map(control)).toEqual([
    "protected",
    "stop",
    "protected",
    "protected",
    "protected",
  ]);
});

test("queue, waiting for input, and terminal replies use their own verified states", () => {
  expect(status(task, "public", "status")).toContain("queued");
  const blocked = { ...active, progress: { ...progress, blocked: true } };
  expect(status(blocked, "public", "status")).toContain("waiting for input");
  expect(status({ ...active, done: true }, "public", "status")).toContain("finished responding");
});

test("a stop request is distinct from a settled cancellation and from lost work", () => {
  const message = (phase: Progress["phase"], done = false) =>
    status({ ...active, done, progress: { ...progress, phase } }, "public", "status");
  expect(message("queued")).toContain("queued");
  expect(message("waiting-for-input")).toContain("waiting for input");
  expect(message("waiting-for-approval")).toContain("waiting for approval");
  expect(message("cancellation-requested")).toContain("waiting for confirmation");
  expect(message("cancellation-requested")).not.toContain("stopped");
  expect(message("cancelled", true)).toContain("stopped");
  expect(message("failed", true)).toContain("couldn't finish");
  expect(message("completed", true)).toContain("finished");
  expect(message("lost", true)).toContain("couldn't verify");
  expect(message("running", true)).not.toContain("finished");
});

test("a stop supersedes a planned lookup while preserving earlier receipts", () => {
  const snapshot: Progress = {
    ...progress,
    phase: "cancelled",
    milestones: [
      { activity: "cms", state: "confirmed", at },
      { activity: "discord", state: "planned", at: at + 1 },
    ],
  };
  const answer = status({ ...active, progress: snapshot, done: true }, "public", "status");
  expect(answer).toContain("stopped");
  expect(answer).toContain("checked the website");
  expect(answer).not.toContain("plan to check");
});

test("a memory proposal never implies a verified fact or a specific external effect", () => {
  const details: Progress = {
    ...progress,
    milestones: [
      { activity: "history", state: "confirmed", at },
      { activity: "memory", state: "confirmed", at },
      { activity: "native", state: "confirmed", at },
      { activity: "action", state: "planned", at },
    ],
  };
  const report = { ...active, progress: details };
  const organizer = status(report, "organizer", "status");
  expect(organizer).toContain("checked the channel history");
  expect(organizer).toContain("proposed a memory");
  expect(organizer).toContain("workspace");
  expect(organizer).not.toMatch(/approved|receipt|verified/iu);
  details.milestones.push({ activity: "action", state: "confirmed", at });
  expect(status(report, "organizer", "status")).toContain("receipt for an approved action");
  for (const viewer of ["public", "requester"] as const)
    expect(status(report, viewer, "status")).not.toMatch(
      /memory|history|workspace|receipt|approved/iu,
    );
  expect(status({ ...report, organizer: false }, "organizer", "status")).not.toMatch(
    /memory|history|workspace|receipt|approved/iu,
  );
  expect(status(report, "organizer", "Did you save the decision?")).toBe(
    "I can't confirm that happened.",
  );
  expect(status(report, "organizer", "Was the email sent?")).toBe("I can't confirm it was sent.");
});

test("queue inspection cannot be mistaken for a proposal or approval", () => {
  const details: Progress = {
    ...progress,
    milestones: [{ activity: "memory", lookup: true, state: "confirmed", at }],
  };
  const report = { ...active, progress: details };
  const answer = status(report, "organizer", "status");
  expect(answer).toContain("checked the memory review queue");
  expect(answer).not.toMatch(/proposed|approved|saved|verified|receipt/iu);
  expect(status(report, "public", "status")).not.toContain("memory");
});

test("confirmed reads stay visible alongside failure and uncertainty after a correction", () => {
  const text = status(active, "requester", "What did you find?");
  expect(text).toContain("checked the website");
  expect(text).not.toContain("Discord events");
  expect(text).toContain("failed");
  expect(text).toContain("can't verify");
  expect(text).toContain("received your change");
  expect(text).toContain("<t:1800000008:R>");
});

test("only the requester gets a receipt for the latest change, separate from any external effect", () => {
  for (const changeState of ["recorded", "applied", "no-remaining-step"] as const) {
    const snapshot = { ...active, progress: { ...progress, changeState } };
    const text = status(snapshot, "requester", "status");
    if (changeState === "recorded") expect(text).toContain("received your change");
    if (changeState === "applied") expect(text).toContain("step included your latest change");
    if (changeState === "no-remaining-step") expect(text).toContain("ended before");
    expect(status(snapshot, "public", "status")).not.toContain("change");
    expect(status(snapshot, "requester", "Did the email go out?")).toBe(
      "I can't confirm it was sent.",
    );
  }
});

test("a newly accepted revision overrides a previous step's receipt until the next poll", () => {
  const snapshot = { ...active, progress: { ...progress, changeState: "applied" as const } };
  const question = "Did you apply my correction?";
  expect(status(snapshot, "requester", question)).toContain("step included");
  expect(status({ ...snapshot, accepted: 2 }, "requester", question)).toBe(
    "I received your change.",
  );
  expect(status(snapshot, "public", question)).toBe("I can't verify that change.");
  expect(status(snapshot, "requester", "Did you apply my change to the roles?")).toBe(
    "I can't confirm that happened.",
  );
});

test("no unconfirmed call implies a successful lookup", () => {
  for (const state of ["planned", "started", "attempted", "failed", "unknown"] as const) {
    const milestones = [{ activity: "cms" as const, state, at }];
    const snapshot = { ...active, progress: { ...progress, milestones } };
    const answer = status(snapshot, "requester", "status");
    expect(answer).not.toContain("checked");
    if (state === "planned") expect(answer).toContain("plan to check the website");
    if (state === "started") expect(answer).toContain("started checking the website");
    if (state === "attempted") expect(answer).toContain("don't have a result yet");
  }
});

test("even a completed turn and successful workspace operation cannot prove delivery", () => {
  const done = { ...active, done: true };
  expect(status(done, "organizer", "Did the email go out?")).toBe("I can't confirm it was sent.");
  const question = "Did you change the roles for all 328 people?";
  expect(control(question)).toBe("status");
  expect(status(done, "requester", question)).toBe("I can't confirm that happened.");
});

test("shared replies cannot expose sensitive text or amplify private diagnostics", () => {
  for (const viewer of ["public", "requester", "organizer"] as const) {
    const publicRoom = { ...active, organizer: false };
    const text = status(publicRoom, viewer, "status");
    expect(text).not.toMatch(/secret|@everyone|workspace|revision/iu);
  }
  expect(status(active, "public", "status")).not.toMatch(/workspace|revision|change/iu);
  expect(status(active, "organizer", "status")).toContain("workspace");
  expect(status(active, "internal", "status")).toContain("Revision 42");
});
