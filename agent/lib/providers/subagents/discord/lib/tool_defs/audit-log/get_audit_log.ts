import { makeURLSearchParams } from "@discordjs/rest";
import { Result } from "better-result";
import { Routes, type RESTGetAPIAuditLogQuery } from "discord-api-types/v10";
import { json, z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { discordSnowflakeSchema } from "../../constants.ts";
import { userNameSchema } from "../../members.ts";

const changeValue = json().optional();
const changeSchema = z.object({
  key: z.string().min(1),
  old_value: changeValue,
  new_value: changeValue,
});
const auditLogSchema = z.object({
  users: z.array(userNameSchema),
  audit_log_entries: z.array(
    z.object({
      id: discordSnowflakeSchema,
      action_type: z.int(),
      user_id: discordSnowflakeSchema.nullish(),
      target_id: z.string().nullish(),
      reason: z.string().nullish(),
      changes: z.array(changeSchema).optional(),
    }),
  ),
});

export const get_audit_log = defineTool({
  access: { risk: "read" },
  description:
    "Get the Discord server's audit log. Use to find who performed admin actions (role changes, bans, channel edits, etc.). Returns entries with action type, executor, target, timestamps, and optional reason. Supports pagination and filtering by user/action type.",
  input: z.strictObject({
    limit: z.int().min(1).max(100).optional(),
    user_id: discordSnowflakeSchema.optional(),
    action_type: z.int().min(1).max(255).optional(),
    before: discordSnowflakeSchema.optional(),
    after: discordSnowflakeSchema.optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const query: RESTGetAPIAuditLogQuery = { limit: input.limit ?? 50 };
    if (input.user_id !== undefined) query.user_id = input.user_id;
    if (input.action_type !== undefined) query.action_type = input.action_type;
    if (input.before !== undefined) query.before = input.before;
    if (input.after !== undefined) query.after = input.after;
    const log = discordResponse(
      auditLogSchema,
      await rest.get(Routes.guildAuditLog(DISCORD_GUILD_ID), { query: makeURLSearchParams(query) }),
      "get audit log",
    );
    if (Result.isError(log)) return log;
    const userNames = new Map(
      log.value.users.map((user) => [user.id, user.global_name ?? user.username]),
    );
    return log.value.audit_log_entries.map((entry) => ({
      id: entry.id,
      actionType: entry.action_type,
      executor: entry.user_id ? (userNames.get(entry.user_id) ?? entry.user_id) : wireNull,
      targetId: entry.target_id ?? wireNull,
      reason: entry.reason ?? wireNull,
      changes: entry.changes,
    }));
  },
});
