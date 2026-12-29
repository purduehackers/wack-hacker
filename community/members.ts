/** @fileoverview Community messages require an allowed source and an independently approved destination. */

import { createGateway } from "ai";

import { DISCORD_IDS } from "../shared/core/discord/constants.ts";
import { includesChannel } from "../shared/discord-ids.ts";
import type { CommunityContext } from "./config.ts";
import { antiSpam } from "./events/anti-spam.ts";
import { bheePing } from "./events/bhee-ping.ts";
import { DECISION_MODEL_ID } from "./events/decision-model.ts";
import { githubCodePreview } from "./events/github-code-preview.ts";
import { praise } from "./events/praise.ts";
import { createTranscriber, transcribeVoiceMessage } from "./events/transcribe-voice-message.ts";
import { modes } from "./features.ts";
import { permitted, type AnyEventHandler } from "./framework/events.ts";
import { createGitHubCodeClient } from "./integrations/github-code.ts";
import { channelIds, discordId, organizerDestination } from "./settings.ts";
import type { Settings } from "./settings.ts";

/** Each parent counts once. Four threads in one room cannot trigger a removal. */
export function moderationPolicy(config: Settings, destination: string, owners: string) {
  const active = (id: string) =>
    includesChannel(config.DISCORD_CHANNEL_IDS, id) &&
    modes(config.COMMUNITY_CHANNEL_MODES, id).events === "live";
  const owned = channelIds.safeParse(owners).data ?? [];
  if (
    !active(destination) ||
    (!organizerDestination(destination, config) &&
      !(config.DISCORD_CHANNEL_IDS.includes("*") && destination === DISCORD_IDS.channels.COMMUNITY))
  )
    return "unavailable" as const;
  return {
    destination,
    observe: active,
    owns: (id: string) =>
      active(id) &&
      (owned.includes(id) || (owners === "*" && config.DISCORD_CHANNEL_IDS.includes("*"))),
  };
}

/** The server's moderation and Hack Night channels can be overridden by deployment. */
export function members(context: CommunityContext): AnyEventHandler[] {
  const { client, config, renew } = context;
  const handlers: AnyEventHandler[] = [praise, githubCodePreview(createGitHubCodeClient())];
  const apiKey = process.env.GROQ_API_KEY;
  if (apiKey) handlers.push(transcribeVoiceMessage(createTranscriber({ apiKey })));
  const moderation = moderationPolicy(
    config,
    process.env.WACK_MODERATION_CHANNEL_ID ?? DISCORD_IDS.channels.COMMUNITY,
    process.env.WACK_MODERATION_CHANNEL_IDS ?? "*",
  );
  if (moderation !== "unavailable") {
    handlers.push(
      antiSpam({
        ...moderation,
        renew,
        privateRoom: () => permitted(client, moderation.destination, config),
      }),
    );
  }

  const hackNight = discordId.safeParse(
    process.env.WACK_HACK_NIGHT_CHANNEL_ID ?? DISCORD_IDS.channels.HACK_NIGHT,
  ).data;
  if (
    hackNight &&
    includesChannel(config.DISCORD_CHANNEL_IDS, hackNight) &&
    !config.ORGANIZER_CHANNEL_IDS.includes(hackNight)
  ) {
    const gateway = createGateway({ teamIdOrSlug: "purdue-hackers" });
    handlers.push(bheePing(gateway.decisionModel(DECISION_MODEL_ID), hackNight));
  }
  return handlers;
}
