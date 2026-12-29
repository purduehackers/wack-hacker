/** @fileoverview Only the two real PH channels can publish outside Discord. */

import { DISCORD_IDS } from "../shared/core/discord/index.ts";
import { includesChannel } from "../shared/discord-ids.ts";
import { channelIds } from "../shared/discord-ids.ts";
import type { CommunityContext } from "./config.ts";
import { autoThread } from "./events/auto-thread.ts";
import { emitDashboardMessages } from "./events/emit-dashboard-message.ts";
import { deleteShipMessage, emitShipMessage } from "./events/emit-ship-message.ts";
import { modes } from "./features.ts";
import type { AnyEventHandler } from "./framework/events.ts";
import { createShipsClient } from "./integrations/ships.ts";
import type { Settings } from "./settings.ts";

const { SHIP, CHECKPOINTS } = DISCORD_IDS.channels;
const dashboard = "https://api.purduehackers.com";

/** Only the original public channels can feed the gallery and dashboard. */
export function shipChannels(
  config: Pick<
    Settings,
    "DISCORD_CHANNEL_IDS" | "ORGANIZER_CHANNEL_IDS" | "COMMUNITY_CHANNEL_MODES"
  >,
  env = process.env,
) {
  const enabled = (id: string) => {
    const channel = modes(config.COMMUNITY_CHANNEL_MODES, id);
    return (
      includesChannel(config.DISCORD_CHANNEL_IDS, id) &&
      channel.events === "live" &&
      channel.threading === "live"
    );
  };
  const allowed =
    channelIds.safeParse(env.PUBLIC_MIRROR_CHANNEL_IDS ?? [SHIP, CHECKPOINTS].join(",")).data ?? [];
  const mirrors = new Set(
    allowed.filter(
      (id) =>
        enabled(id) &&
        !config.ORGANIZER_CHANNEL_IDS.includes(id) &&
        (id === SHIP || id === CHECKPOINTS),
    ),
  );
  return {
    ship: enabled(SHIP) ? SHIP : undefined,
    checkpoint: enabled(CHECKPOINTS) ? CHECKPOINTS : undefined,
    mirrors,
  };
}

/** Thread submissions even if an external mirror is offline. */
export function ships({ config, redis }: CommunityContext): AnyEventHandler[] {
  const rooms = shipChannels(config);
  const handlers: AnyEventHandler[] = [];
  if (rooms.ship || rooms.checkpoint) handlers.push(autoThread(rooms));
  const apiKey = process.env.SHIP_API_KEY?.trim();
  if (apiKey && rooms.mirrors.has(SHIP)) {
    const gallery = createShipsClient({ apiKey });
    handlers.push(emitShipMessage(gallery, redis, rooms.mirrors), deleteShipMessage(gallery));
  }
  const apiToken = process.env.PHACK_API_KEY?.trim();
  const apiUrl = (process.env.PHACK_API_URL ?? dashboard).replace(/\/$/u, "");
  if (apiToken && apiUrl === dashboard && rooms.mirrors.size)
    handlers.push(...emitDashboardMessages({ apiUrl, apiToken, redis, rooms: rooms.mirrors }));
  return handlers;
}
