/** @fileoverview The pilot explains production commands without invoking any service. */
import { expect, test } from "bun:test";

import { MockLanguageModelV4 } from "ai/test";

import { publicAnswer } from "../gateway/facts.ts";
import { route } from "../gateway/route.ts";

const reviewed = Date.parse("2027-01-12");

for (const [question, details] of [
  ["How do I join Purdue Hackers?", ["Hack Night", "Beginners"]],
  ["Does clicking Interested on Discord count as an RSVP?", ["doesn't count", "Luma"]],
  ["What are the rules for #ship?", ["link or attachment", "six words", "thread"]],
  ["How do I post in #checkpoints?", ["#checkpoints", "In #ship, add at least six words"]],
  ["How do I submit my badge artwork?", ["main Wack Hacker bot", "/badge", "2 MiB", "private"]],
  ["How can I stop Wack from publishing my photos?", ["/privacy opt-out", "future", "organizer"]],
  ["How do I save my Commit Overflow update?", ["starter post", "🟩", "✅"]],
  ["How do I mute Commit Overflow reminders?", ["notifications enable:false", "enable:true"]],
] as const)
  test("community help / " + question, async () => {
    const answer = publicAnswer(question, reviewed);
    expect(answer.kind).toBe("reply");
    for (const detail of details) expect(answer.text).toContain(detail);
    expect(answer.text).toContain("[Source](https://");
    const model = new MockLanguageModelV4();
    expect((await route(question, model)).kind).toBe("reply");
    expect(model.doGenerateCalls).toHaveLength(0);
  });

test("a request to act or inspect a record cannot match instructions for members", () => {
  for (const text of [
    "/badge",
    "How do I submit a badge? Also publish my draft",
    "Can you submit my badge?",
    "Am I opted out of publishing?",
    "Disable Commit Overflow reminders for me",
    "Did my Commit Overflow post save?",
    "Where is the next Hack Night?",
  ])
    expect(publicAnswer(text, reviewed)).toEqual({ kind: "decide" });
});

test("expired community instructions retain only a link to the source", () => {
  const expired = publicAnswer("How do I submit my badge?", Date.parse("2027-06-01"));
  expect(expired.text).toContain("docs/plans/badge-discord.md");
  expect(expired.text).not.toContain("`/badge`");
});
