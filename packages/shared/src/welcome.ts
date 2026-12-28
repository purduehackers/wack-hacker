/** @fileoverview The DM and Wack's text answers share one set of choices. */

import { z } from "zod";

export const interests = z.enum(["software", "hardware", "design", "music", "games", "exploring"]);
export const goals = z.enum(["build", "people", "night", "browse"]);
export const stages = z.enum(["building", "idea", "starting"]);

export const choices = z.strictObject({
  goal: goals.or(z.literal("unknown")),
  interests: z.array(interests).max(6),
  stage: stages.or(z.literal("unknown")),
});

export type Choices = z.output<typeof choices>;

export const welcomeAnswer = z.strictObject({
  reply: z.string().trim().min(1).max(600),
  choices,
});

const session = z.uuid();
export const milestone = z.enum([
  "joined",
  "screened",
  "sent",
  "blocked",
  "failed",
  "answered",
  "personalized",
  "recommended",
  "email_offered",
  "email_opened",
  "email_skipped",
  "email_requested",
  "email_failed",
  "intro_invited",
  "intro_reminded",
  "introduced",
  "peer_suggested",
  "project_discussion",
  "peer_contacted",
  "peer_replied",
  "intro_reply",
  "intro_conversation",
  "posted",
  "received_reply",
  "returned",
  "week_two_post",
  "stopped",
]);

export const welcomeRecord = z.strictObject({
  kind: z.literal("record"),
  session,
  milestones: z.array(milestone).max(5),
  turn: z
    .strictObject({
      id: z.uuid(),
      via: z.enum(["welcome", "button", "select", "chat", "form", "activity"]),
      input: z.string().max(4000),
      output: z.string().max(2000),
      choices,
    })
    .optional(),
});

export const welcomeChat = z.strictObject({
  kind: z.literal("chat"),
  session,
  choices,
  text: z.string().trim().min(1).max(4000),
});

export const welcomeRequest = z.discriminatedUnion("kind", [welcomeRecord, welcomeChat]);
export type WelcomeRecord = z.output<typeof welcomeRecord>;
export type WelcomeChat = z.output<typeof welcomeChat>;
export type WelcomeAnswer = z.output<typeof welcomeAnswer>;
export type Milestone = z.output<typeof milestone>;
