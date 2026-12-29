/** @fileoverview Validate Discord identifiers and operation inputs. */
import {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  ThreadAutoArchiveDuration,
} from "discord-api-types/v10";
import { z } from "zod";

/** @fileoverview Input fields shared across Discord tools. */
import { discordSnowflake } from "../../../../../../shared/core/formats.ts";

export { discordSnowflake as discordSnowflakeSchema };

export const reason = z.string().trim().min(1).max(512);

export const httpUrl = z
  .url({ protocol: /^https?$/u, abort: true })
  .max(2_048)
  .refine((value) => {
    const parsed = URL.parse(value);
    return parsed?.username === "" && parsed.password === "";
  }, "expected an HTTP(S) URL without embedded credentials");
export const slowmode = z.int().min(0).max(21_600);
export const autoArchiveDuration = z.enum(["60", "1440", "4320", "10080"]);

export const empty = z.strictObject({});
export const channelId = discordSnowflake.describe("Channel ID");
export const memberId = discordSnowflake.describe("Discord user ID");
export const messageId = discordSnowflake.describe("Message ID");
export const roleId = discordSnowflake.describe("Role ID");

export const channelName = z.string().trim().min(1).max(100);
export const hexColor = z.stringFormat("hex-color", /^#[0-9A-F]{6}$/iu);
export const isoDateTime = z.iso.datetime({ offset: true });

/** Discord rejects any other character in a custom emoji's name. */
export const emojiName = z
  .stringFormat("discord-emoji-name", /^[A-Za-z0-9_]+$/u)
  .min(2)
  .max(32);

export const AUTO_ARCHIVE_DURATIONS = {
  "60": ThreadAutoArchiveDuration.OneHour,
  "1440": ThreadAutoArchiveDuration.OneDay,
  "4320": ThreadAutoArchiveDuration.ThreeDays,
  "10080": ThreadAutoArchiveDuration.OneWeek,
} as const;
export const AUTO_MOD_EVENT_TYPES = {
  1: AutoModerationRuleEventType.MessageSend,
  2: AutoModerationRuleEventType.MemberUpdate,
} as const;
export const AUTO_MOD_ACTION_TYPES = {
  1: AutoModerationActionType.BlockMessage,
  2: AutoModerationActionType.SendAlertMessage,
  3: AutoModerationActionType.Timeout,
  4: AutoModerationActionType.BlockMemberInteraction,
} as const;

export const autoModMetadataSchema = z.strictObject({
  keyword_filter: z.array(z.string().min(1).max(60)).max(1_000).optional(),
  regex_patterns: z.array(z.string().min(1).max(260)).max(10).optional(),
  presets: z
    .array(z.literal([1, 2, 3]))
    .max(3)
    .optional(),
  allow_list: z.array(z.string().min(1).max(60)).max(100).optional(),
  mention_total_limit: z.int().min(1).max(50).optional(),
  mention_raid_protection_enabled: z.boolean().optional(),
});
const autoModCustomMessage = z.string().trim().min(1).max(150);
/**
 * Discord couples an auto-mod action's metadata to its type: only an alert
 * (type 2) carries a channel, only a timeout (type 3) carries a duration. The
 * discriminated union states that directly, so the model sees three concrete
 * shapes rather than one loose object with four cross-field rules attached.
 */
export const autoModActionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal([1, 4]),
    metadata: z.strictObject({ custom_message: autoModCustomMessage.optional() }).optional(),
  }),
  z.strictObject({
    type: z.literal(2),
    metadata: z.strictObject({
      channel_id: discordSnowflake,
      custom_message: autoModCustomMessage.optional(),
    }),
  }),
  z.strictObject({
    type: z.literal(3),
    metadata: z.strictObject({
      duration_seconds: z.int().min(1).max(2_419_200),
      custom_message: autoModCustomMessage.optional(),
    }),
  }),
]);
