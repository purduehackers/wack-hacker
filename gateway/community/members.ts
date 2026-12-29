/** @fileoverview Community messages require an allowed source and an independently approved destination. */
import { createGateway } from "ai";

import { channelIds, discordId, organizerDestination } from "../../shared/policy.ts";
import { modes } from "../features.ts";
import type { Settings } from "../settings.ts";
import type { CommunityContext } from "./config.ts";
import { antiSpam } from "./events/anti-spam.ts";
import { bheePing } from "./events/bhee-ping.ts";
import { DECISION_MODEL_ID } from "./events/decision-model.ts";
import { githubCodePreview } from "./events/github-code-preview.ts";
import { praise } from "./events/praise.ts";
import { permitted, type AnyEventHandler } from "./framework/events.ts";
import { createGitHubCodeClient } from "./integrations/github-code.ts";

/** Each parent counts once. Four threads in one room cannot trigger a removal. */
export function moderationPolicy(config: Settings, destination: string, owners: string) {
  const active = (id: string) =>
    config.DISCORD_CHANNEL_IDS.includes(id) &&
    modes(config.WACK_CONVERSATION, id).social === "live";
  const owned = channelIds.safeParse(owners).data ?? [];
  if (!active(destination) || !organizerDestination(destination, config))
    return "unavailable" as const;
  return {
    destination,
    observe: active,
    owns: (id: string) => active(id) && owned.includes(id),
  };
}

/** The registry never treats a default production channel as an approved pilot destination. */
export function members(context: CommunityContext): AnyEventHandler[] {
  const { client, config, renew } = context;
  const handlers: AnyEventHandler[] = [praise, githubCodePreview(createGitHubCodeClient())];
  const moderation = moderationPolicy(
    config,
    process.env.WACK_MODERATION_CHANNEL_ID ?? "",
    process.env.WACK_MODERATION_CHANNEL_IDS ?? "",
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

  const hackNight = discordId.safeParse(process.env.WACK_HACK_NIGHT_CHANNEL_ID).data;
  if (
    hackNight &&
    config.DISCORD_CHANNEL_IDS.includes(hackNight) &&
    !config.ORGANIZER_CHANNEL_IDS.includes(hackNight)
  ) {
    const gateway = createGateway({ teamIdOrSlug: "purdue-hackers" });
    handlers.push(bheePing(gateway.decisionModel(DECISION_MODEL_ID), hackNight));
  }
  return handlers;
}
