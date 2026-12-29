/** @fileoverview Check finite TLA+ models and require a counterexample for each removed guard. */

import { test } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { check, parseConfig, type CheckOptions, type CheckProgress, type CheckResult } from "tla";

import * as disclosure from "../verification/disclosure.ts";
import * as native from "../verification/native.ts";
import * as ownership from "../verification/ownership.ts";
import * as question from "../verification/question.ts";
import { traces } from "../verification/traces.ts";
import * as trigger from "../verification/trigger.ts";

const directory = join(import.meta.dir, "../verification");
const contract = 'SPECIFICATION Spec\nINVARIANT Safe\nPROPERTY Progress\nCONSTANT Fault = "none"';

const coverage = new Map([
  ["Native", [...native.coverage]],
  ["Question", question.coverage],
  ["Ownership", ownership.coverage],
  ["Disclosure", disclosure.coverage],
  ["Trigger", trigger.coverage],
  [
    "Community",
    [
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "confirmed",
      "unknown",
      "skipped",
      "confirmed",
      "skipped",
      "unknown",
      "skipped",
      "claimed",
      "skipped",
      "confirmed",
    ],
  ],
  ["Control", ["delivered", "uncertain", "retired", "retired", "delivered"]],
  [
    "Effect",
    [
      "confirmed",
      "invalidated",
      "expired",
      "invalidated",
      "invalidated",
      "confirmed",
      "invalidated",
      "invalidated",
      "failed",
      "confirmed",
      "unknown",
      "confirmed",
      "failed",
      "confirmed",
      "unknown",
      "unknown",
      "confirmed",
      "unknown",
      "confirmed",
    ],
  ],
  ["Paint", ["retired", "uncertain", "applied", "uncertain", "applied", "applied"]],
  ["Memory", ["superseded", "revoked", "expired", "merged", "candidate", "discarded"]],
  ["Routine", ["completed", "unknown", "cancelled", "cancelled", "completed"]],
]);

// Two paths may end in the same phase while relying on different authorization checks.
const requiredSteps = new Map([
  ["Native", native.requiredSteps],
  ["Question", question.requiredSteps],
  ["Ownership", ownership.requiredSteps],
  ["Disclosure", disclosure.requiredSteps],
  ["Trigger", trigger.requiredSteps],
  [
    "Community",
    [
      "Reject",
      "Claim Dispatch Unknown",
      "Claim Change Withdraw",
      "Handoff Claim Dispatch Confirm",
      "Claim Handoff Withdraw",
      "Claim Dispatch Handoff Unknown",
      "Legacy Occupied",
      "Claim Legacy",
      "Claim Dispatch Confirm Legacy",
    ],
  ],
  ["Control", ["Pin Stop Advance", "LoseDestination", "Pin Record Apply Project Advance Advance"]],
  [
    "Effect",
    [
      "Approve Revoke Invalidate",
      "Approve Cancel",
      "Evaluate Cancel",
      "Approve Dispatch Settle Crash Resume",
      "Approve Edit Invalidate",
      "Settle Resume Reconcile",
      "Settle LoseAccess Resume",
    ],
  ],
  [
    "Paint",
    [
      "Send LoseAck Supersede",
      "Send LoseAck Claim Elapsed Finish",
      "Claim Handoff Reclaim Send Acknowledge",
      "Send Handoff Reclaim Send Acknowledge",
    ],
  ],
  ["Memory", ["RetireInput", "Classify"]],
  [
    "Routine",
    [
      "Submit HumanAnswers Withdraw",
      "Reserve Crash Recover Investigate Prepare Submit Publish Acknowledge",
    ],
  ],
]);

// A checker error or an unrelated violation cannot count as the expected counterexample.
const witnesses = {
  Native: native.witnesses,
  Question: question.witnesses,
  Ownership: ownership.witnesses,
  Disclosure: disclosure.witnesses,
  Trigger: trigger.witnesses,
  Community: {
    "ignore-event": "Legacy Claim",
    "ignore-schedule": "Legacy Claim",
    "omit-event": "Claim Legacy",
    "omit-schedule": "Claim Legacy",
    bot: "Claim",
    policy: "Claim",
    disabled: "Claim",
    stale: "Claim",
    future: "Claim",
    cron: "Claim",
    alignment: "Claim",
    recheck: "Claim Change Dispatch",
    writer: "Claim Handoff Dispatch",
    late: "Dispatch Handoff Confirm",
    ack: "Dispatch Unknown",
    abandoned: "Dispatch Handoff Unknown Replay",
    unknown: "Dispatch Unknown Replay",
    duplicate: "Dispatch Confirm Replay",
  },
  Control: {
    lease: "Admit",
    duplicate: "Admit Admit",
    reader: "Pin Record Project",
    projection: "Pin Record ReplaceTask Project",
    actor: "Pin Record",
    branch: "Pin Record",
    task: "Pin ReplaceTask Record",
    revision: "Pin CompetingAmendment Record",
    turn: "Pin Record ReplaceTask Apply",
    "stop-actor": "Pin Stop",
    "stop-turn": "Pin ReplaceTask Stop",
  },
  Effect: {
    "role-bypass": "Approve Dispatch",
    unverified: "Approve Dispatch Settle",
    revision: "Approve Edit Dispatch",
    permission: "Approve Revoke Dispatch",
    requester: "Approve Dispatch",
    "second-party": "Approve Dispatch",
    expiry: "Approve Tick Dispatch",
    audience: "Approve Revoke Dispatch",
    unknown: "Approve Dispatch Settle Dispatch",
    cancel: "Approve Cancel Dispatch",
    approver: "Approve Revoke Dispatch",
    content: "Approve Edit Dispatch",
    resume: "Approve Resume",
    receipt: "Approve Dispatch Settle Resume",
    retry: "Approve Dispatch Settle Crash Dispatch",
    "resume-permission": "Approve Dispatch Settle LoseAccess Resume",
  },
  Paint: {
    button: "Acknowledge Supersede Click",
    revision: "Acknowledge Supersede Claim Send",
    window: "Claim Elapsed Send",
    nonce: "Send LoseAck Claim Send",
    ack: "Send LoseAck",
    fence: "Claim Handoff Send",
    "stale-ack": "Send Handoff Acknowledge",
    "reclaim-nonce": "Send Handoff Reclaim Send",
  },
  Memory: {
    veto: "Classify",
    invent: "Classify",
    visibility: "Merge Review Read",
    source: "Review RevokeSource Read",
    review: "Merge Read",
    duplicate: "Merge",
    authority: "Dream",
    delivery: "Review Read Tick Deliver",
    expiry: "Review Tick Read",
    membership: "Review LoseMembership Read",
    revoked: "Review Invalidate Read",
    merged: "RetireInput Read",
  },
  Routine: {
    relevance: "Submit HumanAnswers Publish",
    disabled: "Submit Disable Publish",
    budget: "Prepare Compete Compete Reserve",
    "double-charge": "Reserve Crash Recover Investigate Prepare Reserve",
    policy: "Submit Revise Publish",
    principal: "Submit Revoke Publish",
    window: "Submit Close Publish",
    duplicate: "Publish Recover Investigate Prepare Submit Publish",
  },
};

function faultParameters(source: string, key: string) {
  if (key === "policy") return ["requester", "second-party"];
  if (key === "field")
    return Array.from(source.matchAll(/\bChecked\("([^"]+)"\)/gu), (match) => match[1]);
  assert.equal(key, "reason", "Unregistered fault parameter " + key);
  const domain = /\breason\s+\\in\s+\{([^}]+)\}/u.exec(source)?.[1];
  assert.ok(domain);
  return Array.from(domain.matchAll(/"([^"]+)"/gu), (match) => match[1]).filter(
    (reason) => reason !== "valid",
  );
}

/** Every modeled fault needs its own negative check, including the parameterized guards. */
function checkFaults(source: string, expected: string[]) {
  const declared = new Set<string>();
  for (const [, literal, key] of source.matchAll(/\bFault\s*(?:=|#)\s*(?:"([^"]+)"|(\w+))/gu)) {
    if (literal) {
      declared.add(literal);
      continue;
    }
    assert.ok(key);
    for (const value of faultParameters(source, key)) {
      assert.ok(value);
      declared.add(value);
    }
  }
  assert.ok(declared.size > 0);
  assert.deepEqual([...declared].toSorted(), expected.toSorted(), "Mismatch in fault coverage");
}

/** The pinned checker reports some warnings and skipped checks only through progress events. */
function temporal(progress: CheckProgress[], result: CheckResult) {
  const start = progress.find((event) => event.kind === "liveness-started");
  assert.ok(start?.isComplete && start.branches > 0, "Expected full liveness exploration");
  assert.equal(start.states, result.distinctStates * start.branches);
  assert.equal(start.statistics.queuedStates, 0);
  if (result.status === "success")
    assert.ok(progress.some((event) => event.kind === "liveness-finished"));
}

/** Keep search order stable so that a failed run can reproduce its trace. */
async function explore(input: Pick<CheckOptions, "source" | "config" | "trace">) {
  const progress: CheckProgress[] = [];
  const warnings: boolean[] = [];
  const result = await check({
    ...input,
    workers: 1,
    seed: 1n,
    livenessCheck: "final",
    onFrontEnd: (warned) => warnings.push(warned),
    onProgress: (event) => progress.push(event),
  });
  assert.deepEqual(warnings, [false], "Expected a clean TLA+ parse");
  const errors = [
    "warning",
    "failure",
    "liveness-skipped",
    "state-level-property",
    "constant-level-invariant",
    "endless-counter",
    "violation",
  ];
  assert.deepEqual(
    progress.filter((event) => errors.includes(event.kind)),
    [],
  );
  assert.equal(result.failure, undefined);
  assert.equal(result.mismatch, undefined);
  assert.equal(result.additionalViolation, undefined);
  assert.equal(result.liveCallStack, undefined);
  assert.equal(result.violation?.traceFailure, undefined);
  assert.equal(result.violation?.postcondition, undefined);
  assert.equal(result.violation?.unwitnessed, undefined);
  if (result.status === "success") {
    assert.equal(result.violation, undefined);
    assert.equal(result.violationOutDegrees, undefined);
    assert.equal(result.queuedStates, 0);
  }
  if (result.status !== "liveness-violation") assert.equal(result.violation?.warning, undefined);
  if (!input.trace && (result.status === "success" || result.status === "liveness-violation"))
    temporal(progress, result);
  return result;
}

/** An early proof can return success with states left in the queue. Expand every state. */
function complete(result: CheckResult) {
  assert.equal(result.violation, undefined);
  assert.equal(result.status, "success");
  assert.ok(result.initialStates && result.initialStates.distinct > 0);
  assert.ok(result.distinctStates > result.initialStates.distinct);
  const expanded = result.outDegrees?.reduce((sum, count) => sum + count, 0);
  assert.equal(expanded, result.distinctStates);
}

/** Check both the outcomes and the causes. Cancellation cannot stand in for a lost permission. */
async function replay(name: string, source: string, config: string) {
  const expected = coverage.get(name);
  assert.ok(expected && new Set(expected).size >= 3, name + " needs three distinct outcomes");
  const paths = name === "Native" ? await native.paths() : traces(name);
  assert.deepEqual(
    paths.map((trace) => trace.at(-1)?.state.phase),
    expected,
    name + " traces",
  );
  const required = requiredSteps.get(name);
  assert.ok(required?.length, name + " needs action coverage");
  const steps = paths.map((trace) => trace.map((step) => step.action).join(" "));
  for (const suffix of required)
    assert.ok(
      steps.some((sequence) => sequence.endsWith(" " + suffix)),
      name + " missing " + suffix,
    );
  for (const trace of paths) {
    assert.ok(trace.length > 1);
    for (const [index, observation] of trace.entries()) {
      assert.ok(observation.state.phase);
      if (index > 0) {
        assert.ok(observation.action);
        assert.notDeepEqual(observation.state, trace[index - 1]?.state);
      }
    }
    const result = await explore({ source, config, trace });
    assert.equal(result.status, "success", name);
    assert.equal(result.depth, trace.length);
    assert.ok(result.distinctStates >= trace.length);
  }
  return paths.length;
}

/** Removing weak fairness must expose a stalled worker, even when all guards hold. */
async function checkFairness(source: string, config: string) {
  const result = await explore({
    source,
    config: config.replace("SPECIFICATION Spec", "SPECIFICATION Unfair"),
  });
  assert.equal(result.status, "liveness-violation");
  assert.equal(result.violation?.name, "Progress");
  const { trace, loopStart, warning } = result.violation;
  assert.ok(loopStart !== undefined && loopStart >= 0 && loopStart < trace.length);
  // TLC reports 2259 when the missing fairness constraint permits indefinite stuttering.
  if (warning) assert.equal(warning.code, 2259);
}

test("TLA-ts explores all models and checks safety, liveness and counterexamples", async () => {
  const files = [...new Bun.Glob("*.{tla,cfg}").scanSync(directory)];
  assert.equal(coverage.size, 11);
  assert.deepEqual([...requiredSteps.keys()].toSorted(), [...coverage.keys()].toSorted());
  assert.deepEqual(Object.keys(witnesses).toSorted(), [...coverage.keys()].toSorted());
  const expected = Object.keys(witnesses).flatMap((name) => [name + ".tla", name + ".cfg"]);
  assert.deepEqual(files.toSorted(), expected.toSorted());
  let states = 0;
  let traceCount = 0;
  let counterexamples = 0;
  // The checker shares mutable state across calls. Run one search at a time.
  for (const [name, cases] of Object.entries(witnesses)) {
    const path = join(directory, name);
    const source = await Bun.file(path + ".tla").text();
    const config = await Bun.file(path + ".cfg").text();
    assert.deepEqual(parseConfig(config), parseConfig(contract), name + " configuration");
    checkFaults(source, Object.keys(cases));
    const baseline = await explore({ source, config });
    complete(baseline);
    states += baseline.distinctStates;
    const count = await replay(name, source, config);
    traceCount += count;
    console.log(name, baseline.distinctStates, "states, depth", baseline.depth, "traces", count);
    for (const [fault, suffix] of Object.entries(cases)) {
      const label = name + " without " + fault;
      const mutant = await explore({
        source,
        config: config.replace('"none"', JSON.stringify(fault)),
      });
      assert.equal(mutant.status, "invariant-violation", label);
      assert.equal(mutant.violation?.name, "Safe", label);
      const steps = mutant.violation.trace.map((entry) => entry.action).join(" ");
      assert.ok(steps.endsWith(" " + suffix), label + " produced" + steps);
    }
    await checkFairness(source, config);
    counterexamples += Object.keys(cases).length + 1;
  }
  console.log(
    states,
    "distinct states across models,",
    traceCount,
    "conformance traces,",
    counterexamples,
    "expected counterexamples",
  );
}, 90_000);
