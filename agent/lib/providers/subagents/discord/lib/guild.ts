import { GuildPremiumTier, GuildVerificationLevel } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../shared/core/discord/index.ts";
import { discordSnowflakeSchema } from "./constants.ts";

export const guildSummarySchema = z.object({
  id: z.literal(DISCORD_GUILD_ID),
  name: z.string(),
  description: z.string().nullable(),
});

const guildWithCounts = guildSummarySchema.extend({
  approximate_member_count: z.int().nonnegative(),
  approximate_presence_count: z.int().nonnegative(),
});

export const guildPreviewSchema = guildWithCounts.extend({
  features: z.array(z.string()),
});

export const serverInfoSchema = guildWithCounts.extend({
  owner_id: discordSnowflakeSchema,
  icon: z.string().nullable(),
  banner: z.string().nullable(),
  premium_tier: z.enum(GuildPremiumTier),
  premium_subscription_count: z.int().nonnegative().optional(),
  verification_level: z.enum(GuildVerificationLevel),
});

export const vanitySchema = z.union([
  z.object({ code: z.null() }),
  z.object({ code: z.string().min(1), uses: z.int().nonnegative() }),
]);
