/** @fileoverview Reviewed code pins one occurrence to a local date or a Discord question. */
import { expect, test } from "bun:test";

import { panic } from "better-result";

import type { ChannelPolicy } from "../shared/policy.ts";
import { authorized, deferHelp, localDay, plans, scheduled } from "../shared/routines.ts";

const destinationId = "111111111111111111";
const sourceId = "222222222222222222";
const speakerId = "333333333333333333";
const project: ChannelPolicy = {
  environment: "project",
  memory: "ephemeral",
  initiative: "assist",
  dailyBudget: 2,
  cooldownSeconds: 1800,
  capabilities: ["public.read", "public.create"],
};
const config = plans(
  JSON.stringify({
    [destinationId]: {
      revision: 1,
      routines: ["project-checkin", "hack-night-reminder", "unanswered-help"],
    },
  }),
);
const start = Date.parse("2027-01-11T23:00:00Z");
const input = { destinationId, sourceId, speakerId, at: start };

test("routine plans fail closed, including partial and unreviewed definitions", () => {
  for (const raw of [
    "",
    "{",
    "[]",
    '{"invalid":{"revision":1,"routines":[]}}',
    JSON.stringify({ [destinationId]: { revision: 1, routines: ["custom"] } }),
    JSON.stringify({
      [destinationId]: { revision: 1, routines: ["project-checkin"], organizer: true },
    }),
    JSON.stringify({
      [destinationId]: { revision: 1, routines: ["unanswered-help", "unanswered-help"] },
    }),
  ]) {
    expect(plans(raw)).toEqual({});
    expect(scheduled(start, plans(raw), () => project)).toEqual([]);
  }
});

test("only configured environments and reviewed capabilities can schedule work", () => {
  const plan = config[destinationId];
  if (!plan) return panic("Missing plan");
  for (const patch of [
    { initiative: "off" },
    { initiative: "observe" },
    { environment: "social" },
    { environment: "organizer" },
    { dailyBudget: 0 },
    { capabilities: ["organization.write"] },
    { capabilities: ["public.read"] },
    { capabilities: ["public.create"] },
  ] satisfies Partial<ChannelPolicy>[]) {
    const policy = { ...project, ...patch };
    expect(scheduled(start, config, () => policy)).toEqual([]);
    expect(deferHelp(input, plan, policy)).toEqual([]);
  }
  const suggest = { ...project, initiative: "suggest" } satisfies ChannelPolicy;
  expect(scheduled(start, config, () => suggest)).toEqual([]);
  expect(deferHelp(input, plan, suggest)).toHaveLength(1);
});

test("a speaker can opt out without transferring authority to a routine", () => {
  const plan = config[destinationId];
  if (!plan) return panic("Missing plan");
  expect(deferHelp(input, { ...plan, optOuts: [speakerId] }, project)).toEqual([]);
  const [job] = deferHelp(input, plan, project);
  if (!job) return panic("Expected a help opportunity");
  expect(job.scheduledAt).toBe(start + 90_000);
  expect(job.occurrenceId).toBe("unanswered-help:" + destinationId + ":" + sourceId);
  expect(job).not.toHaveProperty("organizer");
  expect(authorized(job, plan, project)).toBe(true);
  expect(authorized({ ...job, occurrenceId: "other" }, plan, project)).toBe(false);
  expect(authorized({ ...job, sourceId: speakerId }, plan, project)).toBe(false);
  expect(authorized(job, { ...plan, revision: 2 }, project)).toBe(false);
  expect(authorized(job, { ...plan, optOuts: [speakerId] }, project)).toBe(false);
  expect(authorized(job, plan, { ...project, dailyBudget: 3 })).toBe(false);
  expect(authorized(job, undefined, project)).toBe(false);
});

test("a project scope change invalidates queued work without disturbing unscoped plans", () => {
  const plan = config[destinationId];
  const [legacy] = deferHelp(input, plan, project);
  const parent = { ...project, projectScope: "parent" } satisfies ChannelPolicy;
  const [scoped] = deferHelp(input, plan, parent);
  if (!legacy || !scoped) return panic("Missing help occurrence");
  expect(legacy.policyHash).toBe(
    "4480c730decc37203fda2bf8a42820e8c3c4c9930fe89b80870930373ac359f8",
  );
  expect(authorized(legacy, plan, parent)).toBe(false);
  expect(authorized(scoped, plan, parent)).toBe(true);
  expect(authorized(scoped, plan, { ...parent, projectScope: "thread" })).toBe(false);
  expect(authorized(scoped, plan, project)).toBe(false);
});

test("scheduled work follows Indianapolis wall time through retries and DST", () => {
  expect(scheduled(start - 1, config, () => project)).toEqual([]);
  const jobs = scheduled(start, config, () => project);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({
    routineId: "project-checkin",
    scheduledAt: start,
    occurrenceId: "project-checkin:" + destinationId + ":2027-01-11",
  });
  expect(jobs[0]).not.toHaveProperty("speakerId");
  expect(scheduled(start + 899_999, config, () => project)).toEqual(jobs);
  expect(scheduled(start + 900_000, config, () => project)).toEqual([]);
  const summer = Date.parse("2027-06-07T22:00:00Z");
  expect(scheduled(summer, config, () => project)).toHaveLength(1);
  expect(scheduled(summer + 3_600_000, config, () => project)).toEqual([]);
  const friday = Date.parse("2027-01-15T23:05:00Z");
  const [event] = scheduled(friday, config, () => ({ ...project, environment: "community" }));
  expect(event?.routineId).toBe("hack-night-reminder");
  const [projectReminder] = scheduled(friday, config, () => project);
  expect(projectReminder?.routineId).toBe("hack-night-reminder");
  const checkinsOnly = {
    [destinationId]: { revision: 2, routines: ["project-checkin" as const], optOuts: [] },
  };
  expect(scheduled(friday, checkinsOnly, () => project)).toEqual([]);
  expect(scheduled(friday, config, () => ({ ...project, environment: "organizer" }))).toEqual([]);
  expect(scheduled(start, config, () => ({ ...project, environment: "community" }))).toEqual([]);
  expect(localDay(Date.parse("2027-03-15T03:59:59Z"))).toBe("2027-03-14");
  expect(localDay(Date.parse("2027-03-15T04:00:00Z"))).toBe("2027-03-15");
});
