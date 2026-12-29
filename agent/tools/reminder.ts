/** @fileoverview An organizer controls only their own timed posts in this private parent. */
import { Result } from "better-result";
import { defineDynamic, defineTool } from "eve/tools";

import { recheckCapability, sessionCapability } from "../../shared/access.ts";
import { database } from "../../shared/database.ts";
import { receiptOutput } from "../../shared/receipt.ts";
import {
  reminderInput,
  reminderScope,
  nextReminder,
  listReminders,
} from "../../shared/reminders.ts";
import { wireNull } from "../../shared/wire.ts";
import { effectScope } from "../lib/effect-interaction.ts";
import { applyReminder, reminderDecision } from "../lib/reminder-interaction.ts";

const tool = defineTool({
  description:
    "Manage the requesting organizer's scheduled posts in this private parent channel. List before editing or cancelling and use the exact revision. The default posts literal text. Set schedule.mode to prompt only when asked to generate a fresh post each run. Prompts cannot use organizer tools. Use no pings and either an ISO runAt with offset or a five-field cron and IANA timezone (default Purdue local America/Indiana/Indianapolis). The requester must approve each change in Discord. Confirmed means the schedule was saved. Only a completed delivery receipt means it posted. Never repeat an unknown outcome.",
  inputSchema: reminderInput,
  approval: {
    async request({ session, toolInput, abortSignal }) {
      const scope = effectScope(session);
      const value = reminderInput.safeParse(toolInput).data;
      if (
        !value ||
        !scope ||
        abortSignal.aborted ||
        !reminderScope(scope.owner, scope.parent) ||
        ("schedule" in value && !nextReminder(value.schedule, Date.now())) ||
        !(await recheckCapability(session.auth.current, "organization.write"))
      )
        return "denied";
      return value.action === "list" ? "not-applicable" : "user-approval";
    },
    async response({ session, request, response }) {
      return (await reminderDecision(session, request, response))
        ? { status: "allowed" }
        : { status: "rejected", reason: "Use the requesting organizer’s Discord buttons." };
    },
  },
  async execute(input, ctx) {
    const value = reminderInput.safeParse(input).data;
    const denied = { status: "failed" } as const;
    if (!value || ctx.abortSignal.aborted) return denied;
    if (value.action !== "list")
      return applyReminder(ctx.session, ctx.callId, value, ctx.abortSignal);
    const scope = effectScope(ctx.session);
    const target = scope && reminderScope(scope.owner, scope.parent);
    const db = database();
    if (
      !target ||
      !db ||
      !(await recheckCapability(ctx.session.auth.current, "organization.write"))
    )
      return denied;
    const result = await Result.tryPromise(() => listReminders(db, target, Date.now()));
    if (Result.isError(result) || ctx.abortSignal.aborted) return denied;
    return { status: "listed", reminders: result.value } as const;
  },
  toModelOutput(output) {
    if ("reminders" in output) return { type: "json", value: output };
    return receiptOutput(output);
  },
});

export default defineDynamic(({ session }) => {
  const user = session.auth.current;
  return !session.parent &&
    !session.schedule &&
    user &&
    sessionCapability(session.auth, "organization.write") &&
    reminderScope(user.principalId, String(user.attributes.channelId)) &&
    database()
    ? tool
    : wireNull;
});
