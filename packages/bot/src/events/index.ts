/**
 * The event registry.
 *
 * Explicit, for the same reason the command registry is: the prior implementation
 * discovered handlers by scanning barrel re-exports, so a forgotten export
 * silently unregistered a behaviour.
 *
 * Order within the list does not matter — the router buckets handlers by kind
 * and runs each bucket concurrently — except that `kind: "mention"` handlers
 * always complete before `kind: "message"` ones, which is how `agent-chat`
 * claims a message before the community handlers see it.
 */

import { isOptedOut } from "@repo/shared/privacy";
import type { RedisClient } from "@repo/shared/redis";
import type { Reporter } from "@repo/shared/result/observe";
import { createGateway } from "ai";

import { createTurnMessageStore } from "../agent/turn-messages.ts";
import { createDeduplicator } from "../framework/dedup.ts";
import type { AnyEventHandler } from "../framework/events.ts";
import { createCmsClient } from "../integrations/cms.ts";
import { commitEvents } from "../integrations/commit-overflow.ts";
import { createGitHubCodeClient } from "../integrations/github-code.ts";
import { createImageDropStore } from "../integrations/image-drop.ts";
import { createShipsClient } from "../integrations/ships.ts";
import type { ConversationFlow } from "../utils/conversation/index.ts";
import { agentChat, conversationDone } from "./agent-chat.ts";
import { antiSpam } from "./anti-spam.ts";
import { autoThread } from "./auto-thread.ts";
import { bheePing } from "./bhee-ping.ts";
import { chatFeedback } from "./chat-indexer.ts";
import { emitDashboardMessages } from "./emit-dashboard-message.ts";
import { deleteShipMessage, emitShipMessage } from "./emit-ship-message.ts";
import { githubCodePreview } from "./github-code-preview.ts";
import { imageDropRemoval, imageDropUploads } from "./image-drops.ts";
import { praise } from "./praise.ts";
import { rsvpReminder } from "./rsvp-reminder.ts";
import { createTranscriber, transcribeVoiceMessage } from "./transcribe-voice-message.ts";

export interface EventDeps {
  readonly commitSecret?: string | undefined;
  readonly redis: RedisClient;
  readonly agent: ConversationFlow;
  readonly reporter: Reporter;
  readonly cmsApiKey: string;
  readonly shipApiKey: string;
  readonly dashboardApiUrl: string;
  readonly dashboardApiToken: string;
  readonly groqApiKey: string;
  readonly vercelToken: string;
}

export function buildEventHandlers(deps: EventDeps): readonly AnyEventHandler[] {
  const cms = createCmsClient({ apiKey: deps.cmsApiKey });
  const drops = createImageDropStore(deps.redis);
  const ships = createShipsClient({ apiKey: deps.shipApiKey });
  const turnMessages = createTurnMessageStore(deps.redis);
  const gateway = createGateway({ apiKey: deps.vercelToken, teamIdOrSlug: "purdue-hackers" });

  return [
    ...commitEvents(
      deps.commitSecret
        ? { secret: deps.commitSecret, optedOut: (id: string) => isOptedOut(deps.redis, id) }
        : undefined,
    ),
    agentChat({ agent: deps.agent }),
    conversationDone({ agent: deps.agent, turnMessages }),
    chatFeedback({ turnMessages, reporter: deps.reporter }),
    praise,
    autoThread,
    rsvpReminder({ cms, reporter: deps.reporter }),
    githubCodePreview(createGitHubCodeClient(), createDeduplicator(deps.redis)),
    emitShipMessage(ships, deps.redis),
    deleteShipMessage(ships),
    imageDropUploads({ cms, drops, redis: deps.redis, reporter: deps.reporter }),
    imageDropRemoval({ cms, drops }),
    ...emitDashboardMessages({
      apiUrl: deps.dashboardApiUrl,
      apiToken: deps.dashboardApiToken,
      redis: deps.redis,
    }),
    transcribeVoiceMessage(createTranscriber({ apiKey: deps.groqApiKey })),
    bheePing(gateway.decisionModel("typesafe-ai/jev-1.14.0")),
    antiSpam(),
  ];
}
