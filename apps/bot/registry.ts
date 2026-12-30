/** @fileoverview Bind commands and tasks to this Discord application. */

import { configuredBadges } from "@wack/badges/delivery.ts";

import { commands } from "./commands/index.ts";
import { commitOverflow } from "./commit.ts";
import type { BotContext } from "./config.ts";
import { hackNight } from "./hack.ts";
import { members } from "./members.ts";
import { badgeSchedule } from "./schedules/badges.ts";
import { bufferSnapshots } from "./schedules/buffer-snapshots.ts";
import { ships } from "./ships.ts";
import { socials } from "./socials.ts";

/** Build one registry after login so every workflow has the verified client identity. */
export function registry(
  client: BotContext["client"],
  config: BotContext["config"],
  redis: BotContext["redis"],
  reporter: BotContext["reporter"],
  renew: BotContext["renew"],
) {
  const context = { client, config, redis, reporter, renew };
  const commit = commitOverflow(context);
  const night = hackNight(context);
  const badges = configuredBadges(redis, config.DISCORD_CHANNEL_IDS);
  return {
    badges,
    commands: commands(context),
    events: [...members(context), ...ships(context), ...commit.events, ...night.events],
    schedules: [
      ...night.schedules,
      ...commit.schedules,
      ...socials(context),
      ...(process.env.BUFFER_API_KEY &&
      process.env.BUFFER_ORGANIZATION_IDS &&
      process.env.TURSO_DATABASE_URL
        ? [bufferSnapshots]
        : []),
      ...(badges.enabled ? [badgeSchedule(badges)] : []),
    ],
  };
}
