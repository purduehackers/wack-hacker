import { expect, test } from "bun:test";

import { wireNull } from "@wack/io/json.ts";

import { isPhotoAnnouncement } from "../../schedules/hack-night-cleanup.ts";

test("Sunday cleanup skips chatter, unrelated threads and previous weeks", () => {
  const thread = { name: "Hack Night Images - 01/01", ownerId: "bot" };
  // Friday at 8 PM in Indiana falls on Saturday in UTC.
  const announcement = {
    author: { id: "bot" },
    createdAt: new Date("2027-01-02T01:00:00Z"),
    thread,
  };
  const recent = [
    { ...announcement, thread: wireNull },
    { ...announcement, author: { id: "someone" } },
    { ...announcement, thread: { ...thread, ownerId: "someone" } },
    { ...announcement, thread: { ...thread, name: "Other thread" } },
    { ...announcement, createdAt: new Date("2026-12-26T01:00:00Z") },
    announcement,
  ];
  expect(
    recent.find((message) => isPhotoAnnouncement(message, "bot", "hack-night-2027-01-01")),
  ).toBe(announcement);
});
