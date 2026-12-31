import { channelIds, includesChannel } from "@wack/discord/ids.ts";
import { botAccess } from "@wack/discord/staging.ts";
import { z } from "zod";

export const settings = z
  .object({
    ...botAccess.shape,
    DISCORD_BOT_TOKEN: z.string().trim().min(1),
    REDIS_URL: z.url({ protocol: /^rediss?$/u }),
    DISCORD_CHANNEL_IDS: channelIds.default(["*"]),
    ORGANIZER_CHANNEL_IDS: channelIds.default([]),
    WELCOME_ENABLED: z.enum(["true", "false"]).optional(),
  })
  .refine(
    ({ DISCORD_CHANNEL_IDS: rooms, ORGANIZER_CHANNEL_IDS: privateRooms }) =>
      rooms.length > 0 && privateRooms.every((id) => includesChannel(rooms, id)),
    "Check the Discord channel scope.",
  );

export type Settings = z.output<typeof settings>;

/** Only the installation responsible for the full guild can welcome new arrivals. */
export function welcomeMode(config: Settings) {
  if (config.WELCOME_ENABLED !== "true") return "off";
  return config.DISCORD_CHANNEL_IDS.includes("*") ? "guild" : "direct";
}
