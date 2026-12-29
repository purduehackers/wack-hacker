/** @fileoverview Keep the guild command surface stable while each provider checks its own dependencies. */
import { Result } from "better-result";
import { MessageFlags } from "discord.js";

import { configuredBadges } from "../badges/delivery.ts";
import { commitCredential } from "../commit.ts";
import type { CommunityContext } from "../config.ts";
import type { SlashCommand } from "../framework/commands.ts";
import { hackNightSettings } from "../hack.ts";
import { createCmsClient } from "../integrations/cms.ts";
import { createDashboardWriter, pilotDashboard } from "../integrations/dashboard.ts";
import { createEventDirectory } from "../integrations/event-directory.ts";
import { createImageDropStore } from "../integrations/image-drop.ts";
import { createPhackLinkWriter } from "../integrations/phack-links.ts";
import { badgeCommand, builder as badge } from "./badge.ts";
import { commitCommand } from "./commit-overflow.ts";
import { builder as hackNight, hackNightCommand } from "./hack-night.ts";
import { builder as imageDrop, imageDropCommand } from "./image-drop.ts";
import { builder as phack, phackCommand } from "./phack.ts";
import { ping } from "./ping.ts";
import { privacyCommand } from "./privacy.ts";

function unavailable(builder: SlashCommand["builder"], content: string): SlashCommand {
  return {
    builder,
    async execute(interaction, runtime) {
      if (!runtime || (await runtime.renew())) {
        if (interaction.deferred) await interaction.editReply({ content });
        else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
      }
      return Result.ok();
    },
    async autocomplete(interaction, runtime) {
      if (!runtime || (await runtime.renew())) await interaction.respond([]);
      return Result.ok();
    },
  };
}

/** The pilot dashboard cannot change the live event version. */
function eventCommands(context: CommunityContext) {
  const target = hackNightSettings(context);
  const noGallery = unavailable(
    imageDrop,
    "I need an approved photo channel for a private drop or a connected public gallery.",
  );
  if (!target)
    return [
      unavailable(
        hackNight,
        "I need an approved Hack Night channel before I can start or reset it.",
      ),
      noGallery,
    ];

  const { redis, reporter } = context;
  const apiKey = process.env.PAYLOAD_CMS_API_KEY?.trim();
  const cms =
    apiKey && target.archive ? createCmsClient({ apiKey, renew: target.canArchive }) : undefined;
  const directory = cms
    ? createEventDirectory({ cms, redis, reporter })
    : { suggest: async () => [] };
  const shared = { target, drops: createImageDropStore(redis), directory };
  const photos =
    target.restricted || cms ? imageDropCommand({ ...shared, ...(cms && { cms }) }) : noGallery;
  const vercelToken = process.env.VERCEL_API_TOKEN?.trim();
  const connectionString = process.env.DASHBOARD_GLOBAL_CONFIG?.trim();
  const dashboard =
    vercelToken && connectionString && target.archive
      ? createDashboardWriter({ vercelToken, connectionString, renew: target.canArchive })
      : Result.ok(pilotDashboard(context, target));
  const command = Result.isOk(dashboard)
    ? hackNightCommand({ ...shared, ...(cms && { cms }), dashboard: dashboard.value })
    : unavailable(
        hackNight,
        "I couldn’t verify the Hack Night dashboard. I left the channel unchanged.",
      );
  return [command, photos];
}

/** Registered commands use the same gateway as conversational replies and approvals. */
export function commands(context: CommunityContext): readonly SlashCommand[] {
  const { redis, config } = context;
  const badges = configuredBadges(redis, config.DISCORD_CHANNEL_IDS);
  const token = process.env.PHACK_TOKEN?.trim();
  const url = process.env.PHACK_URL?.trim() || "https://phack.rs";
  const shortener =
    token &&
    token !== config.DISCORD_BOT_TOKEN &&
    token !== config.AGENT_INGRESS_SECRET &&
    /^https:\/\/phack\.rs\/?$/u.test(url);
  return [
    ping,
    badges.enabled
      ? badgeCommand(badges)
      : unavailable(
          badge,
          "I couldn’t connect to the badge workshop. Your files stayed in Discord.",
        ),
    commitCommand(
      redis,
      {
        reader: commitCredential(config, process.env.COMMIT_OVERFLOW_READER_SECRET),
        publisher: commitCredential(config),
      },
      config,
    ),
    privacyCommand(redis),
    ...eventCommands(context),
    shortener
      ? phackCommand(createPhackLinkWriter(token, url, redis))
      : unavailable(phack, "I need a dedicated phack.rs connection to create short links."),
  ];
}
