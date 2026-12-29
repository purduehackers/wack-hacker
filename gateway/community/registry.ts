/** @fileoverview Bind commands and tasks to the same gateway identity and lease. */
import { badgeSchedule, configuredBadges } from "./badges/delivery.ts";
import { commands } from "./commands/index.ts";
import { commitOverflow } from "./commit.ts";
import type { CommunityContext } from "./config.ts";
import { hackNight } from "./hack.ts";
import { members } from "./members.ts";
import { ships } from "./ships.ts";
import { socials } from "./socials.ts";

/** Build one registry after login so every workflow has the verified client identity. */
export function registry(
  client: CommunityContext["client"],
  config: CommunityContext["config"],
  redis: CommunityContext["redis"],
  reporter: CommunityContext["reporter"],
  renew: CommunityContext["renew"],
) {
  const context = { client, config, redis, reporter, renew };
  const commit = commitOverflow(context);
  const night = hackNight(context);
  const badges = configuredBadges(redis, config.DISCORD_CHANNEL_IDS);
  return {
    commands: commands(context),
    events: [...members(context), ...ships(context), ...commit.events, ...night.events],
    schedules: [
      ...night.schedules,
      ...commit.schedules,
      ...socials(context),
      ...(badges.enabled ? [badgeSchedule(badges)] : []),
    ],
  };
}
