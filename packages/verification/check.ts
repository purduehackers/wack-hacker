/** @fileoverview Check finite TLA+ models and require a counterexample for each removed guard. */

import { test } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { check, parseConfig, type CheckOptions, type CheckProgress, type CheckResult } from "tla";

const contract = 'SPECIFICATION Spec\nINVARIANT Safe\nPROPERTY Progress\nCONSTANT Fault = "none"';

/** Bind each observed transition to its model action, including changes with the same phase. */
export function via<T extends { phase: string }>(path: T[], ...actions: string[]) {
  assert.equal(actions.length + 1, path.length);
  return path.map((state, index) => {
    if (!index) return { state };
    const action = actions[index - 1];
    assert.ok(action);
    return { state, action };
  });
}

interface Model {
  coverage: readonly string[];
  requiredSteps: readonly string[];
  witnesses: Record<string, string>;
  paths: () => Trace[] | Promise<Trace[]>;
}
type Trace = { state: { phase: string }; action?: string }[];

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
async function replay(name: string, source: string, config: string, model: Model) {
  const expected = model.coverage;
  assert.ok(new Set(expected).size >= 3, name + " needs three distinct outcomes");
  const paths = await model.paths();
  assert.deepEqual(
    paths.map((trace) => trace.at(-1)?.state.phase),
    expected,
    name + " traces",
  );
  const required = model.requiredSteps;
  assert.ok(required.length, name + " needs action coverage");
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

/** Require a matching model, config and conformance suite for every registered case. */
export function verify(directory: string, models: Record<string, Model>) {
  test("TLA-ts explores all models and checks safety, liveness and counterexamples", async () => {
    const files = [...new Bun.Glob("*.{tla,cfg}").scanSync(directory)];
    assert.ok(Object.keys(models).length > 0);
    const expected = Object.keys(models).flatMap((name) => [name + ".tla", name + ".cfg"]);
    assert.deepEqual(files.toSorted(), expected.toSorted());
    let states = 0;
    let traceCount = 0;
    let counterexamples = 0;
    // The checker shares mutable state across calls. Run one search at a time.
    for (const [name, model] of Object.entries(models)) {
      const cases = model.witnesses;
      const path = join(directory, name);
      const source = await Bun.file(path + ".tla").text();
      const config = await Bun.file(path + ".cfg").text();
      assert.deepEqual(parseConfig(config), parseConfig(contract), name + " configuration");
      checkFaults(source, Object.keys(cases));
      const baseline = await explore({ source, config });
      complete(baseline);
      states += baseline.distinctStates;
      const count = await replay(name, source, config, model);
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
}
