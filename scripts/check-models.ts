/** @fileoverview Check finite TLA+ models and require a counterexample for each removed guard. */
import assert from "node:assert/strict";
import { join } from "node:path";

import { Result } from "better-result";
import { check, parseConfig, type CheckOptions, type CheckProgress, type CheckResult } from "tla";

import { traces } from "../verification/traces.ts";

const directory = join(import.meta.dir, "../verification");
const contract = 'SPECIFICATION Spec\nINVARIANT Safe\nPROPERTY Progress\nCONSTANT Fault = "none"';

const coverage = new Map([
  ["Control", ["delivered", "uncertain", "retired", "retired"]],
  ["Effect", ["confirmed", "invalidated", "expired", "invalidated", "invalidated"]],
  ["Paint", ["retired", "uncertain", "applied", "uncertain"]],
  ["Memory", ["superseded", "revoked", "expired", "merged"]],
  ["Routine", ["completed", "unknown", "cancelled", "cancelled", "completed"]],
]);

// Two paths may end in the same phase while relying on different authorization checks.
const requiredSteps = new Map([
  ["Control", ["Pin Stop Advance", "LoseDestination"]],
  ["Effect", ["Approve Revoke Invalidate", "Approve Cancel", "Evaluate Cancel"]],
  ["Paint", ["Send LoseAck Supersede", "Send LoseAck Claim Elapsed Finish"]],
  ["Memory", ["RetireInput"]],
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
  Control: {
    lease: "Admit",
    duplicate: "Admit Admit",
    actor: "Pin Record",
    branch: "Pin Record",
    task: "Pin ReplaceTask Record",
    revision: "Pin CompetingAmendment Record",
    turn: "Pin Record ReplaceTask Apply",
    "stop-actor": "Pin Stop",
    "stop-turn": "Pin ReplaceTask Stop",
  },
  Effect: {
    revision: "Approve Edit Dispatch",
    permission: "Approve Revoke Dispatch",
    requester: "Approve Dispatch",
    "second-party": "Approve Dispatch",
    expiry: "Approve Tick Dispatch",
    audience: "Approve Revoke Dispatch",
    unknown: "Approve Dispatch Settle Dispatch",
    cancel: "Approve Cancel Dispatch",
  },
  Paint: {
    button: "Acknowledge Supersede Click",
    revision: "Acknowledge Supersede Claim Send",
    window: "Claim Elapsed Send",
    nonce: "Send LoseAck Claim Send",
    ack: "Send LoseAck",
  },
  Memory: {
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
  const paths = traces(name);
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

const result = await Result.tryPromise(async () => {
  const files = [...new Bun.Glob("*.{tla,cfg}").scanSync(directory)];
  assert.equal(coverage.size, 5);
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
});
if (Result.isError(result)) {
  console.error(result.error.cause);
  process.exitCode = 1;
}
