import type {
  APIAutoModerationAction,
  APIAutoModerationActionMetadata,
  APIAutoModerationRuleTriggerMetadata,
} from "discord-api-types/v10";
import { z } from "zod";

import {
  AUTO_MOD_ACTION_TYPES,
  type autoModActionSchema,
  type autoModMetadataSchema,
  discordSnowflakeSchema,
} from "./constants.ts";

/** Copy only fields supplied by the caller so partial updates keep existing values. */
export function autoModMetadata(input: z.output<typeof autoModMetadataSchema>) {
  const metadata: APIAutoModerationRuleTriggerMetadata = {};
  if (input.keyword_filter !== undefined) metadata.keyword_filter = input.keyword_filter;
  if (input.regex_patterns !== undefined) metadata.regex_patterns = input.regex_patterns;
  if (input.presets !== undefined) metadata.presets = input.presets;
  if (input.allow_list !== undefined) metadata.allow_list = input.allow_list;
  if (input.mention_total_limit !== undefined)
    metadata.mention_total_limit = input.mention_total_limit;
  if (input.mention_raid_protection_enabled !== undefined) {
    metadata.mention_raid_protection_enabled = input.mention_raid_protection_enabled;
  }
  return metadata;
}

/** Match alert and timeout metadata to the corresponding Discord action. */
export function autoModAction(
  input: z.output<typeof autoModActionSchema>,
): APIAutoModerationAction {
  const type = AUTO_MOD_ACTION_TYPES[input.type];
  if (input.metadata === undefined) return { type };
  const metadata: APIAutoModerationActionMetadata = {};
  if (input.metadata.custom_message !== undefined)
    metadata.custom_message = input.metadata.custom_message;
  if (input.type === 2) metadata.channel_id = input.metadata.channel_id;
  if (input.type === 3) metadata.duration_seconds = input.metadata.duration_seconds;
  return { type, metadata };
}

export const autoModRule = z.object({
  id: discordSnowflakeSchema,
  name: z.string(),
  event_type: z.int(),
  trigger_type: z.int(),
  enabled: z.boolean(),
  trigger_metadata: z.object({
    keyword_filter: z.array(z.string()).optional(),
    regex_patterns: z.array(z.string()).optional(),
    presets: z.array(z.int()).optional(),
    allow_list: z.array(z.string()).optional(),
    mention_total_limit: z.int().optional(),
    mention_raid_protection_enabled: z.boolean().optional(),
  }),
  actions: z.array(
    z.object({
      type: z.int(),
      metadata: z
        .object({
          custom_message: z.string().nullish(),
          channel_id: discordSnowflakeSchema.optional(),
          duration_seconds: z.int().optional(),
        })
        .optional(),
    }),
  ),
  exempt_roles: z.array(discordSnowflakeSchema),
  exempt_channels: z.array(discordSnowflakeSchema),
});

/** Present the rule and its exceptions consistently across all four operations. */
export function summarizeAutoModRule(rule: z.output<typeof autoModRule>) {
  return {
    id: rule.id,
    name: rule.name,
    eventType: rule.event_type,
    triggerType: rule.trigger_type,
    enabled: rule.enabled,
    triggerMetadata: rule.trigger_metadata,
    actions: rule.actions,
    exemptRoles: rule.exempt_roles,
    exemptChannels: rule.exempt_channels,
  };
}
