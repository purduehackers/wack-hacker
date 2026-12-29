/** @fileoverview Rehearse the conversation limits with a local clock and no Discord connection. */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import { attention, Bursts } from "../gateway/attention.ts";
import { features, modes } from "../gateway/features.ts";

const ray = { channel: "social", owner: "ray", direct: true, source: "ping" };
const first = "100000000000000001";
const second = "100000000000000002";
const passive = {
  text: "is Wack coming?",
  direct: false,
  promoted: false,
  owner: false,
  control: false,
};
const working = { ...passive, reason: "thread" as const, promoted: true, owner: true };

test("a nickname in a conversation does not invite Wack", () => {
  expect(attention(passive)).toBe("ignore");
  expect(attention({ ...passive, direct: true })).toBe("answer");
});

test("a reply to another contributor supplies an estimate without starting work", () => {
  expect(attention({ ...passive, reason: "reference", text: "15 irons" })).toBe("observe");
});

test("an expected speaker may answer the open question without a ping", () => {
  expect(attention({ ...passive, reason: "expected", text: "probably 30" })).toBe("answer");
  expect(attention({ ...passive, reason: "continuity", text: "probably 30" })).toBe("observe");
});

test("a participant cannot interrupt a promoted thread by asking for changes", () => {
  const change = { ...working, text: "only last year", control: true };
  expect(attention(change)).toBe("answer");
  expect(attention({ ...change, owner: false })).toBe("observe");
  expect(attention({ ...change, promoted: false })).toBe("observe");
});

test("the owner's chat with someone else stays between them", () => {
  expect(attention({ ...working, reason: "reference", text: "stop", control: true })).toBe(
    "observe",
  );
  expect(attention({ ...working, text: "Dinner at six?" })).toBe("ignore");
  expect(attention({ ...working, text: "thank you!" })).toBe("answer");
});

for (const text of ["> don't publish", "`stop`", "<@123> stop", "/reset", "yes", "go ahead"]) {
  test("ignore unaddressed text even during work — " + text, () => {
    expect(attention({ ...working, text, control: true })).toBe("ignore");
    expect(attention({ ...passive, text, reason: "expected" })).toBe("ignore");
  });
}

describe("fragment grouping", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test("a ping and three fragments yield one ordered request after 620 ms of quiet", async () => {
    const buffer = new Bursts();
    const start = buffer.collect(ray);
    for (const source of ["help", "me", "plan a workshop"]) {
      jest.advanceTimersByTime(300);
      expect(await buffer.collect({ ...ray, direct: false, source })).toEqual([]);
    }
    jest.advanceTimersByTime(619);
    expect(buffer.pending("social", "ray")).toBe(true);
    jest.advanceTimersByTime(1);
    expect(buffer.pending("social", "ray")).toBe(false);
    expect(await start).toEqual(["ping", "help", "me", "plan a workshop"]);
  });

  test("a continuous burst closes two seconds after the ping", async () => {
    const buffer = new Bursts();
    const start = buffer.collect(ray);
    for (const source of ["one", "two", "three"]) {
      jest.advanceTimersByTime(550);
      expect(await buffer.collect({ ...ray, direct: false, source })).toEqual([]);
    }
    jest.advanceTimersByTime(350);
    expect(buffer.pending("social", "ray")).toBe(false);
    expect(await start).toEqual(["ping", "one", "two", "three"]);
  });

  test("the twelfth distinct message closes a burst without waiting", async () => {
    const buffer = new Bursts();
    const start = buffer.collect(ray);
    for (let i = 1; i <= 11; i++) {
      const item = { ...ray, direct: false, source: String(i) };
      expect(await buffer.collect(item)).toEqual([]);
      if (i === 3) expect(await buffer.collect(item)).toEqual([]);
    }
    expect(await start).toHaveLength(12);
    expect(buffer.pending("social", "ray")).toBe(false);
  });

  test("two concurrent speakers and separate audiences never share a prompt", async () => {
    const buffer = new Bursts();
    const start = buffer.collect(ray);
    expect(buffer.pending("social", "alex")).toBe(false);
    expect(buffer.pending("private", "ray")).toBe(false);
    const other = buffer.collect({ ...ray, owner: "alex", source: "another ping" });
    await buffer.collect({ ...ray, owner: "alex", source: "15 irons", direct: false });
    jest.advanceTimersByTime(620);
    expect(await start).toEqual(["ping"]);
    expect(await other).toEqual(["another ping", "15 irons"]);
  });

  test("a reference selects just one of the speaker's simultaneous topics", async () => {
    const buffer = new Bursts();
    const synth = buffer.collect({ ...ray, branch: "synth", reference: "synth-question" });
    const event = buffer.collect({ ...ray, branch: "event", source: "event-ping" });
    expect(buffer.pending("social", "ray")).toBe(false);
    expect(buffer.pending("social", "ray", "unknown")).toBe(false);
    expect(buffer.pending("social", "ray", "ping", "event")).toBe(false);
    expect(buffer.pending("social", "ray", "synth-question")).toBe(true);
    expect(buffer.cancel("social", "ray")).toBe(false);
    await buffer.collect({ ...ray, reference: "ping", source: "30 people", direct: false });
    jest.advanceTimersByTime(620);
    expect(await synth).toEqual(["ping", "30 people"]);
    expect(await event).toEqual(["event-ping"]);
  });

  test("stop or resolution can retire just one pending burst immediately", async () => {
    const buffer = new Bursts();
    const start = buffer.collect(ray);
    expect(buffer.cancel("social", "alex")).toBe(false);
    expect(buffer.cancel("social", "ray", "unrelated")).toBe(false);
    expect(buffer.cancel("social", "ray")).toBe(true);
    expect(buffer.pending("social", "ray")).toBe(false);
    expect(await start).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });
});

test("pilot switches isolate channels and accept per-feature overrides", () => {
  const parsed = features.safeParse(
    JSON.stringify({ [first]: { threading: "off", inline: "shadow" }, [second]: "off" }),
  );
  expect(parsed.success).toBe(true);
  expect(modes(parsed.data, first)).toEqual({
    inline: "shadow",
    threading: "off",
    context: "live",
    social: "live",
    grouping: "live",
    milestones: "live",
    followups: "live",
  });
  expect(Object.values(modes(parsed.data, second))).toEqual(Array(7).fill("off"));
  expect(Object.values(modes(undefined, first))).toEqual(Array(7).fill("live"));
});

test("invalid pilot settings cannot silently turn on live behavior", () => {
  for (const input of [
    "invalid",
    "[]",
    '{"all":"live"}',
    JSON.stringify({ [first]: { social: "yes" } }),
    JSON.stringify({ [first]: { typo: "off" } }),
  ])
    expect(features.safeParse(input).success).toBe(false);
});
