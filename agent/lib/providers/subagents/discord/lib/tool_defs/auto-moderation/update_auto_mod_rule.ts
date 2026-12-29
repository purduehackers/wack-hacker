import { Routes, type RESTPatchAPIAutoModerationRuleJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import {
  autoModActionSchema,
  autoModMetadataSchema,
  AUTO_MOD_EVENT_TYPES,
  discordSnowflakeSchema,
} from "../../constants.ts";
import {
  autoModAction,
  autoModMetadata,
  autoModRule,
  summarizeAutoModRule,
} from "../../moderation.ts";

export const update_auto_mod_rule = defineTool({
  access: { risk: "destructive" },
  description: "Update an auto-moderation rule's name, trigger, actions, or enabled status.",
  input: z.strictObject({
    rule_id: discordSnowflakeSchema,
    name: z.string().trim().min(1).max(100).optional(),
    event_type: z.literal([1, 2]).optional(),
    trigger_metadata: autoModMetadataSchema.optional(),
    actions: z.array(autoModActionSchema).min(1).max(3).optional(),
    enabled: z.boolean().optional(),
    exempt_roles: z.array(discordSnowflakeSchema).max(20).optional(),
    exempt_channels: z.array(discordSnowflakeSchema).max(50).optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const body: RESTPatchAPIAutoModerationRuleJSONBody = {};
    if (input.name !== undefined) body.name = input.name;
    if (input.event_type !== undefined) body.event_type = AUTO_MOD_EVENT_TYPES[input.event_type];
    if (input.trigger_metadata !== undefined)
      body.trigger_metadata = autoModMetadata(input.trigger_metadata);
    if (input.actions !== undefined) body.actions = input.actions.map(autoModAction);
    if (input.enabled !== undefined) body.enabled = input.enabled;
    if (input.exempt_roles !== undefined) body.exempt_roles = input.exempt_roles;
    if (input.exempt_channels !== undefined) body.exempt_channels = input.exempt_channels;
    return discordResponse(
      autoModRule,
      await rest.patch(Routes.guildAutoModerationRule(DISCORD_GUILD_ID, input.rule_id), {
        body,
      }),
      "update auto moderation rule",
    ).map(summarizeAutoModRule);
  },
});
