import { expect, test } from "bun:test";

import { isManaged, withinFence } from "./ownership.ts";

test("sandbox cleanup requires both the manager and workload tags", () => {
  const tags = { managedBy: "wack-hacker", workload: "discord-bot", generation: "1" };
  expect(isManaged(tags)).toBe(true);
  expect(isManaged(undefined)).toBe(false);
  expect(isManaged({ managedBy: tags.managedBy })).toBe(false);
  expect(isManaged({ ...tags, workload: "agent" })).toBe(false);
  expect(isManaged({ ...tags, managedBy: "other" })).toBe(false);
});

test("a stale cleanup pass cannot remove a newer or unidentifiable generation", () => {
  expect(withinFence("1", 2)).toBe(true);
  expect(withinFence("2", 2)).toBe(true);
  for (const tag of [undefined, "", "0", "-1", " 2", "02", "2.0", "3", "1e0"]) {
    expect(withinFence(tag, 2)).toBe(false);
  }
  expect(withinFence("9007199254740993", 1e16)).toBe(false);
});
