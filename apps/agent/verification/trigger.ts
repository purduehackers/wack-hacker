/** @fileoverview Each trace follows the same routine machine that drives the SQL conformance tests. */

import { panic } from "better-result";
import { initialTransition, transition } from "xstate";

import { routine } from "../tests/machines/routine.ts";

const changes = {
  RevisePlan: "policy",
  Redirect: "destination",
  Reschedule: "time",
  SwapKind: "kind",
  Resolve: "missing",
  ChangeOwner: "owner",
  InsertSpeaker: "speaker",
  UpdateListing: "listing",
  HumanResponse: "response",
  DeleteQuestion: "deleted",
  ReplaceQuestion: "question",
  EditQuestion: "edited",
  LoseRole: "role",
  OptOut: "optout",
  AmendCommitment: "commitment",
  EditReminder: "reminder",
};

const stages = {
  Due: "DUE",
  Claim: "CLAIM",
  Investigate: "investigating",
  Prepare: "prepared",
  Submit: "submitted",
  Acknowledge: "completed",
  Timeout: "unknown",
  Skip: "skipped",
  Withdraw: "cancelled",
};

type Kind = "provider-event" | "commitment-due" | "reminder";
type Event = keyof typeof changes | keyof typeof stages | "Release";

function persisted(action: Event): action is keyof typeof stages {
  return Object.hasOwn(stages, action);
}

const submit = ["Prepare", "Submit"] as const;
const delivery = [...submit, "Release", "Acknowledge"] as const;

export const coverage = [
  "completed",
  "completed",
  "completed",
  "completed",
  "unknown",
  "skipped",
  ...Array.from({ length: 18 }, () => "cancelled"),
];
export const requiredSteps = [
  "Release Acknowledge",
  "Release Timeout",
  "Investigate Resolve Skip",
  "Submit UpdateListing RevisePlan Withdraw",
  "Submit HumanResponse Withdraw",
  "Submit DeleteQuestion Withdraw",
  "Submit ReplaceQuestion Withdraw",
  "Submit EditQuestion Withdraw",
  "Submit LoseRole Withdraw",
  "Submit OptOut Withdraw",
  "Submit AmendCommitment Withdraw",
  "Submit EditReminder Withdraw",
];

export const witnesses = {
  policy: "Submit RevisePlan Release",
  destination: "Submit Redirect Release",
  time: "Submit Reschedule Release",
  kind: "Submit SwapKind Release",
  missing: "Submit Resolve Release",
  owner: "Submit ChangeOwner Release",
  speaker: "Submit InsertSpeaker Release",
  listing: "Submit UpdateListing Release",
  response: "Submit HumanResponse Release",
  deleted: "Submit DeleteQuestion Release",
  question: "Submit ReplaceQuestion Release",
  edited: "Submit EditQuestion Release",
  role: "Submit LoseRole Release",
  optout: "Submit OptOut Release",
  commitment: "Submit AmendCommitment Release",
  reminder: "Submit EditReminder Release",
};

/** A changed source and the Discord call are observable between two durable phases. */
function path(origin: Kind | "calendar-question", ...tail: Event[]) {
  const anchored = origin === "calendar-question";
  const kind: Kind = anchored ? "provider-event" : origin;
  let [snapshot] = initialTransition(routine);
  const changed = new Set<string>();
  let sent = false;
  const observe = () => ({
    kind,
    anchored,
    phase: snapshot.value,
    changed: new Set(changed),
    sent,
  });
  const trace: { state: ReturnType<typeof observe>; action?: Event }[] = [{ state: observe() }];
  for (const action of ["Due", "Claim", "Investigate", ...tail] as const) {
    if (action === "Release") sent = true;
    else if (persisted(action)) {
      const event = { type: stages[action] };
      if (!snapshot.can(event)) return panic("Invalid trigger transition " + action);
      [snapshot] = transition(routine, snapshot, event);
    } else changed.add(changes[action]);
    trace.push({ action, state: observe() });
  }
  return trace;
}

/** Recheck every source coordinate after SQL submission, including competing changes. */
export function paths() {
  return [
    path("provider-event", ...delivery),
    path("calendar-question", ...delivery),
    path("commitment-due", ...delivery),
    path("reminder", ...delivery),
    path("reminder", ...submit, "Release", "Timeout"),
    path("commitment-due", "Resolve", "Skip"),
    path("provider-event", ...submit, "UpdateListing", "Withdraw"),
    path("provider-event", ...submit, "UpdateListing", "RevisePlan", "Withdraw"),
    path("provider-event", ...submit, "HumanResponse", "Withdraw"),
    path("calendar-question", ...submit, "HumanResponse", "Withdraw"),
    path("calendar-question", ...submit, "DeleteQuestion", "Withdraw"),
    path("calendar-question", ...submit, "ReplaceQuestion", "Withdraw"),
    path("calendar-question", ...submit, "EditQuestion", "Withdraw"),
    path("calendar-question", ...submit, "LoseRole", "Withdraw"),
    path("calendar-question", ...submit, "OptOut", "Withdraw"),
    path("provider-event", ...submit, "InsertSpeaker", "Withdraw"),
    path("commitment-due", ...submit, "ChangeOwner", "Withdraw"),
    path("commitment-due", ...submit, "AmendCommitment", "Withdraw"),
    path("commitment-due", ...submit, "Redirect", "Withdraw"),
    path("reminder", ...submit, "Resolve", "Withdraw"),
    path("reminder", ...submit, "EditReminder", "Withdraw"),
    path("reminder", ...submit, "Reschedule", "Withdraw"),
    path("reminder", ...submit, "SwapKind", "Withdraw"),
    path("reminder", ...submit, "RevisePlan", "Withdraw"),
  ];
}
