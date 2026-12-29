/** @fileoverview Discord permission copy. Only the original tool input determines what can execute. */
import { json, z } from "zod";

import { stored } from "./json.ts";

const parameters = stored(z.record(z.string(), json()));
const schedule = stored(
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("once"), runAt: z.iso.datetime({ offset: true }) }),
    z.object({
      type: z.literal("recurring"),
      cron: z
        .string()
        .max(128)
        .regex(/^[\dA-Za-z*,/ -]+$/u),
      timezone: z
        .string()
        .max(128)
        .regex(/^[\w+/-]+$/u),
    }),
  ]),
);
const unsafe =
  /[\p{C}<>@[\]|`~\\]|(?:https?:|www\.)|\d{15,}|(?:password|secret|token|api[_ -]?key)\s*[:=]|(?:sk-|ghp_|xox[baprs]-)\w{8,}/iu;

/** Permit emphasis on values, never links, mentions, blocks or whole bold sentences. */
function line(input: unknown, limit: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((raw) => !unsafe.test(raw) && !/^(?:#|[-+] )/u.test(raw))
    .transform((raw) => raw.replace(/\s+/gu, " "))
    .refine(
      (text) =>
        !text.replace(/\*\*[^*]+\*\*/gu, "").includes("*") && !/^\*\*[^*]+\*\*$/u.test(text),
    )
    .safeParse(input).data;
}

/** The renderer emphasizes only short, plain labels. */
export function approvalLabel(value: unknown) {
  return z
    .string()
    .refine((text) => !text.includes("*"))
    .safeParse(line(value, 120)).data;
}

function actionFor(operation: string, raw: unknown) {
  const verb = operation.replace(/^(?:bulk_|dangerously_)/u, "").split("_")[0];
  return z
    .string()
    .transform((text) =>
      text.replace(/[?.!]+$/u, "").replace(/^[A-Z]/u, (first) => first.toLowerCase()),
    )
    .refine(
      (action) =>
        !action.includes("?") && (action.startsWith(verb + " ") || operation === "schedule_task"),
    )
    .safeParse(line(raw, 160)).data;
}

function scheduleLine(spec: z.output<typeof schedule>) {
  if (spec.type === "once")
    return "Runs once on <t:" + Math.floor(Date.parse(spec.runAt) / 1000) + ":f>.";
  const parts = spec.cron.trim().split(/\s+/u);
  const [minute, hour, day, month, weekday] = parts;
  if (
    parts.length === 5 &&
    minute &&
    hour &&
    /^\d+$/u.test(minute) &&
    /^\d+$/u.test(hour) &&
    day === "*" &&
    month === "*" &&
    (weekday === "*" || weekday === "1-5")
  ) {
    return (
      (weekday === "*" ? "Every day" : "Every weekday") +
      " at **" +
      hour.padStart(2, "0") +
      ":" +
      minute.padStart(2, "0") +
      "** (" +
      spec.timezone +
      ")."
    );
  }
  return "Repeats on `" + spec.cron + "` (" + spec.timezone + ").";
}

/** Older pinned agents supplied a description and schedule but no separate approval copy. */
function scheduledAction(proposal: string | undefined, description: unknown) {
  const label = approvalLabel(description);
  const action =
    proposal ?? label?.replace(/^[A-Z]/u, (first) => first.toLowerCase()).replace(/[.?!]+$/u, "");
  if (!action || /\b(?:tomorrow|today|every|in \d+|\d+:\d+|\d+ ?[ap]m)\b/iu.test(action))
    return "schedule a task here";
  const message = action.match(/^send (an? |the )?(.+?)(?: here| in this (?:thread|channel))?$/iu);
  if (message?.[2] && !action.includes("*"))
    return "send " + (message[1] ?? "") + "**" + message[2] + "** here";
  if (!proposal && !/^(?:remind|post|send|schedule|run|check|share|notify) /u.test(action))
    return "schedule **" + label + "** here";
  return action.replace(/ (?:here|in this (?:thread|channel))$/iu, "") + " here";
}

function fallback(operation: string, fields: z.output<typeof parameters>) {
  const action =
    operation
      .replaceAll("_", " ")
      .replace(/[^a-z\d -]/giu, "")
      .trim() || "run this action";
  for (const key of [
    "title",
    "name",
    "subject",
    "label",
    "filename",
    "summary",
    "event_name",
    "repository",
    "project",
    "slug",
  ]) {
    const value = approvalLabel(fields[key]);
    if (value) return action + " **" + value + "**";
  }
  const channel = z
    .string()
    .regex(/^\d{17,20}$/u)
    .safeParse(fields.channel_id).data;
  return channel ? action + " in <#" + channel + ">" : action;
}

/** Derive a permission question from a proposal, preferring independently verified scope. */
export function approvalPrompt(name: string, input: unknown, verifiedAction?: string) {
  const operation = name.split("__").at(-1) ?? name;
  const fields = parameters.safeParse(input).data ?? {};
  const proposed = actionFor(operation, fields.approval_action);
  let action = verifiedAction ?? proposed ?? fallback(operation, fields);
  let detail = line(fields.approval_subtext, 220);
  if (operation === "schedule_task") {
    action = scheduledAction(proposed, fields.description);
    const spec = schedule.safeParse(fields.schedule).data;
    const timing = spec && scheduleLine(spec);
    // Do not show a stale model countdown next to the actual time.
    if (timing)
      detail =
        detail && !/\b(?:minutes?|hours?|tomorrow|today|every|\d+:\d+|\d+ ?[ap]m)\b/iu.test(detail)
          ? timing + " " + detail
          : timing;
  }
  // Publishing only changes visibility. This call cannot establish downstream notification behavior.
  if (
    (operation === "publish_event" || operation === "unpublish_event") &&
    detail &&
    /e-?mail|notif|invitation/iu.test(detail)
  )
    detail = undefined;
  if (verifiedAction && detail && (operation === "assign_role" || operation === "remove_role")) {
    const count = detail.match(/(\d+)\*{0,2} (?:members|people|users)/iu)?.[1];
    if (count && !verifiedAction.includes("**" + count + "** members")) detail = undefined;
  }
  const question = "Allow Wack Hacker to " + action + "?";
  return detail ? question + "\n-# " + detail : question;
}
