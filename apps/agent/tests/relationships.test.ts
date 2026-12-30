/** @fileoverview Simulate concurrent readers of the same short-lived Discord branch records. */

import { expect, test } from "bun:test";

import { Relationships, type Input } from "../gateway/relationships.ts";

function room() {
  const state = new Map<string, string>();
  const ledger = {
    async read(key: string) {
      return state.get(key);
    },
    async cas(key: string, expected: string | undefined, value: string, ttl: number) {
      expect(ttl).toBe(1800);
      if (state.get(key) !== expected) return false;
      state.set(key, value);
      return true;
    },
  };
  return { graph: new Relationships(ledger), restart: () => new Relationships(ledger), state };
}

const parent = "makers";
function ask(source: string, text: string, owner = "ray"): Input {
  return { parent, channel: parent, source, owner, at: Date.now(), text, direct: true };
}

async function question(graph: Relationships, source: string, owner = "ray") {
  await graph.record(ask(source, source + " workshop?", owner), source);
  return graph.record({ ...ask(source + "-bot", "How many?", "bot"), reference: source }, source, {
    bot: true,
    question: true,
  });
}

test("five simultaneous topics survive a restart without stashing raw messages", async () => {
  const { graph, restart, state } = room();
  const members = ["ray", "alex", "sam", "anne", "morgan"];
  await Promise.all(members.map((owner) => question(graph, "synth-" + owner, owner)));
  const restored = restart();
  for (const owner of members) {
    const input = { ...ask("next", "30", owner), direct: false };
    expect(await restored.resolve(input)).toMatchObject({
      kind: "match",
      reason: "expected",
      branch: { id: "synth-" + owner },
    });
    expect(await restored.resolve({ ...input, parent: "other", channel: "other" })).toEqual({
      kind: "ignore",
    });
  }
  expect([...state.values()].join("")).not.toMatch(/workshop|How many/u);
});

test("two topics from one speaker require clarification unless the topic or reply is clear", async () => {
  const { graph } = room();
  await question(graph, "synth");
  await question(graph, "pcb");
  expect(await graph.resolve(ask("msg", "turn that into a plan"))).toEqual({ kind: "ambiguous" });
  expect(await graph.resolve(ask("msg", "can you do it for me?"))).toEqual({ kind: "ambiguous" });
  expect(await graph.resolve(ask("msg", "the synth one"))).toMatchObject({
    kind: "match",
    reason: "continuity",
    branch: { id: "synth" },
  });
  expect(
    await graph.resolve({ ...ask("msg", "the synth one"), reference: "pcb-bot" }),
  ).toMatchObject({ kind: "match", reason: "reference", branch: { id: "pcb" } });
  expect(await graph.resolve({ ...ask("msg", "30"), direct: false })).toEqual({ kind: "ignore" });
  expect(await graph.resolve(ask("msg", "when is the next Hack Night?"))).toEqual({ kind: "new" });
});

test("a pending question breaks a tie without overriding an explicit topic or message", async () => {
  const { graph } = room();
  await graph.record(ask("synth", "synth workshop"), "synth");
  await question(graph, "pcb");
  const follow = ask("next", "can you do it for me?");
  expect(await graph.resolve(follow)).toMatchObject({
    kind: "match",
    reason: "expected",
    branch: { id: "pcb" },
  });
  expect(await graph.resolve({ ...follow, text: "the synth one" })).toMatchObject({
    kind: "match",
    branch: { id: "synth" },
  });
  expect(await graph.resolve({ ...follow, reference: "synth" })).toMatchObject({
    kind: "match",
    reason: "reference",
    branch: { id: "synth" },
  });
  expect(await graph.resolve({ ...follow, owner: "alex" })).toEqual({ kind: "new" });
  expect(await graph.resolve({ ...follow, direct: false })).toEqual({ kind: "ignore" });
});

test("recent replies to this speaker break a tie, even if someone else spoke last", async () => {
  const { graph } = room();
  const follow = ask("next", "make it shorter");
  const now = follow.at;
  for (const [id, offset] of [
    ["intro", 30_000],
    ["draft", 7000],
  ] as const) {
    await graph.record({ ...ask(id, id), at: now - offset - 500 }, id);
    await graph.record(
      { ...ask(id + "-bot", "Here.", "bot"), reference: id, at: now - offset },
      id,
      { bot: true },
    );
  }
  await graph.record({ ...ask("other", "more", "alex"), at: now - 1000 }, "intro");
  await graph.record(
    { ...ask("other-bot", "OK", "bot"), reference: "other", at: now - 500 },
    "intro",
    { bot: true },
  );
  expect(await graph.resolve(follow)).toMatchObject({ kind: "match", branch: { id: "draft" } });
  expect(await graph.resolve({ ...follow, at: now + 68_000 })).toEqual({ kind: "new" });
});

test("a delayed mention can consult chat without binding to an old task by the word now", async () => {
  const { graph } = room();
  const next = ask("next", "do you get it now");
  const at = next.at - 10 * 60_000;
  await graph.record({ ...ask("hello", "are you smarter now?"), at: at - 60_000 }, "hello");
  await graph.record({ ...ask("art", "help me draw a butterfly"), at }, "art");
  await graph.record(
    { ...ask("guide", "Step by step?", "bot"), at: at + 1000, reference: "art" },
    "art",
    { bot: true, question: true },
  );
  expect(await graph.resolve(next)).toEqual({ kind: "new" });
  expect(await graph.resolve({ ...next, direct: false })).toEqual({ kind: "ignore" });
  expect(await graph.resolve({ ...next, text: "the butterfly one" })).toMatchObject({
    kind: "match",
    branch: { id: "art" },
  });
});

test("only the intended speaker gets 75 seconds to answer a question without a ping", async () => {
  const { graph } = room();
  const branch = await question(graph, "synth");
  const reply = { ...ask("msg", "probably 30"), direct: false };
  const until = branch?.until ?? 0;
  expect(await graph.resolve({ ...reply, at: until - 1 })).toMatchObject({
    kind: "match",
    reason: "expected",
  });
  expect(await graph.resolve({ ...reply, at: until })).toEqual({ kind: "ignore" });
  expect(await graph.resolve({ ...reply, owner: "alex" })).toMatchObject({
    kind: "match",
    reason: "continuity",
  });
  expect(await graph.resolve({ ...reply, text: "yes" })).toEqual({ kind: "ignore" });
  expect(await graph.resolve({ ...reply, reference: "unknown" })).toEqual({ kind: "ignore" });
  await graph.record(reply, "synth");
  expect(await graph.resolve({ ...reply, source: "another" })).toEqual({ kind: "ignore" });
});

test("contributions can supply estimates to one open discussion without addressing Wack", async () => {
  const { graph } = room();
  await question(graph, "synth");
  const alex = { ...ask("a", "probably 30", "alex"), direct: false };
  const sam = { ...ask("b", "15 irons", "sam"), direct: false };
  for (const message of [alex, sam]) {
    const result = await graph.resolve(message);
    expect(result).toMatchObject({ kind: "match", reason: "continuity", branch: { id: "synth" } });
    if (result.kind === "match") await graph.record(message, result.branch.id);
  }
  expect(
    await graph.resolve({ ...ask("c", "when is the next Hack Night?", "alex"), direct: false }),
  ).toEqual({ kind: "ignore" });
  expect(await graph.resolve({ ...ask("d", "yes", "sam"), direct: false })).toEqual({
    kind: "ignore",
  });
  await question(graph, "pcb");
  expect(await graph.resolve({ ...ask("e", "40 people", "morgan"), direct: false })).toEqual({
    kind: "ignore",
  });
  expect(await graph.resolve(ask("f", "turn that synth workshop into a plan"))).toMatchObject({
    kind: "match",
    reason: "continuity",
    branch: { id: "synth" },
  });
});

test("three people can contribute on one path and each source increments its revision once", async () => {
  const { graph, restart } = room();
  await question(graph, "synth");
  const alex = { ...ask("a", "probably 30", "alex"), direct: false, reference: "synth-bot" };
  const sam = { ...ask("b", "15 irons", "sam"), direct: false, reference: "a" };
  expect(await graph.resolve(alex)).toMatchObject({ kind: "match", reason: "reference" });
  await Promise.all([graph.record(alex, "synth"), graph.record(alex, "synth")]);
  expect(await graph.resolve(sam)).toMatchObject({ kind: "match", reason: "reference" });
  await graph.record(sam, "synth");
  const branch = await restart().get(parent, "synth");
  expect(branch?.revision).toBe(4);
  expect(branch?.participants.toSorted()).toEqual(["alex", "ray", "sam"]);
  expect(branch?.expected).toBe("ray");
  expect(branch?.refs.map((ref) => ref.source)).toEqual(["synth", "synth-bot", "a", "b"]);
  await graph.record({ ...ask("q", "How many spare?", "bot"), reference: "b" }, "synth", {
    bot: true,
    question: true,
  });
  expect(await graph.resolve({ ...ask("c", "5", "sam"), direct: false })).toMatchObject({
    kind: "match",
    reason: "expected",
  });
});

test("promotions have one winner, and retries can only bind the winner's original thread", async () => {
  const { graph, restart } = room();
  await question(graph, "synth");
  await graph.record(ask("a", "make that a plan", "alex"), "synth");
  await graph.record(ask("b", "make that a plan", "sam"), "synth");
  const [winner, other] = await Promise.all([
    graph.reserve(parent, "synth", "a"),
    restart().reserve(parent, "synth", "b"),
  ]);
  expect(winner).toBe(other);
  expect(["a", "b"]).toContain(winner ?? "");
  const source = winner ?? "";
  expect(await graph.promote(parent, "synth", source === "a" ? "b" : "a", "wrong")).toBe(false);
  expect(await restart().promote(parent, "synth", source, "thread")).toBe(true);
  await graph.release(parent, "synth", source);
  expect(await restart().promote(parent, "synth", source, "thread")).toBe(true);
  expect(await graph.promote(parent, "synth", source, "another")).toBe(false);
  expect(
    await restart().resolve({ ...ask("m", "how is it going?"), channel: "thread" }),
  ).toMatchObject({
    kind: "match",
    reason: "thread",
    branch: { leader: source === "a" ? "alex" : "sam", owner: "ray", thread: "thread" },
  });
  expect(await graph.resolve({ ...ask("m", "go ahead"), reference: "synth" })).toMatchObject({
    kind: "match",
    branch: { thread: "thread" },
  });
});

test("only the original winner can release an unconfirmed creation", async () => {
  const { graph } = room();
  await question(graph, "synth");
  expect(await graph.reserve(parent, "synth", "invented")).toBeUndefined();
  expect(await graph.reserve(parent, "synth", "synth")).toBe("synth");
  await graph.release(parent, "synth", "wrong");
  expect((await graph.get(parent, "synth"))?.reservation).toBe("synth");
  await graph.release(parent, "synth", "synth");
  expect((await graph.get(parent, "synth"))?.reservation).toBeUndefined();
});

test("an unrelated group thread cannot inherit a parent conversation or start a nested promotion", async () => {
  const { graph } = room();
  await question(graph, "synth");
  const group = { ...ask("group-msg", "do that"), channel: "group" };
  expect(await graph.resolve({ ...group, reference: "synth" })).toEqual({ kind: "new" });
  expect(await graph.record(group, "synth")).toBeUndefined();
  await graph.record(group, "group-msg");
  expect(await graph.reserve(parent, "group-msg", "group-msg")).toBeUndefined();
  expect(await graph.resolve({ ...ask("other", "go ahead"), reference: "group-msg" })).toEqual({
    kind: "new",
  });
  expect(
    await graph.resolve({
      ...group,
      source: "new",
      owner: "alex",
      text: "any news?",
      direct: false,
    }),
  ).toEqual({ kind: "ignore" });
});

test("writing another branch in the same channel cannot revive an idle topic", async () => {
  const { graph } = room();
  await graph.record({ ...ask("old", "synth"), at: Date.now() - 1_801_000 }, "old");
  await question(graph, "pcb");
  expect(await graph.get(parent, "old")).toBeUndefined();
  expect(await graph.resolve({ ...ask("next", "that one"), reference: "old" })).toEqual({
    kind: "new",
  });
});

test("invalid stored edges cannot be used as context or overwritten on a failed read", async () => {
  const { graph, state } = room();
  state.set("paths:" + parent, "invalid");
  expect(await graph.resolve(ask("1", "do that"))).toEqual({ kind: "ignore" });
  expect(await graph.record(ask("1", "do that"), "1")).toBeUndefined();
  expect(state.get("paths:" + parent)).toBe("invalid");
});
