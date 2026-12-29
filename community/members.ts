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
import { permitted, type AnyEventHandler } from "./framework/events.ts";
import { createGitHubCodeClient } from "./integrations/github-code.ts";
/** The installation serving the full guild owns moderation across channels. */
export function members(context: CommunityContext): AnyEventHandler[] {
  const { client, config, renew } = context;
  const handlers: AnyEventHandler[] = [praise, githubCodePreview(createGitHubCodeClient())];
  const apiKey = process.env.GROQ_API_KEY;
  if (apiKey) handlers.push(transcribeVoiceMessage(createTranscriber({ apiKey })));
  if (config.DISCORD_CHANNEL_IDS.includes("*")) {
    const destination = DISCORD_IDS.channels.COMMUNITY;
    handlers.push(
      antiSpam({
        destination,
        observe: (id) => includesChannel(config.DISCORD_CHANNEL_IDS, id),
        owns: (id) => includesChannel(config.DISCORD_CHANNEL_IDS, id),
        renew,
        privateRoom: () => permitted(client, destination, config),
      }),
    );
  }
  const hackNight = DISCORD_IDS.channels.HACK_NIGHT;
  if (
    includesChannel(config.DISCORD_CHANNEL_IDS, hackNight) &&
    !config.ORGANIZER_CHANNEL_IDS.includes(hackNight)
  ) {
    const gateway = createGateway({ teamIdOrSlug: "purdue-hackers" });
    handlers.push(bheePing(gateway.decisionModel(DECISION_MODEL_ID), hackNight));
  }
  return handlers;
}
