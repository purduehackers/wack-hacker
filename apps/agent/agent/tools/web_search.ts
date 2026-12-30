/** @fileoverview Treat the web as a public destination for every caller. */

import { discordSnapshot } from "@wack/discord/members.ts";
import { defineDynamic, type DynamicContext } from "eve/tools";
import { webSearch } from "eve/tools/web_search";

import {
  discordRead,
  recheckCapability,
  sessionCapability,
  type DiscordReader,
} from "../../lib/access.ts";
import { audienceCheck } from "../../lib/memory/discord.ts";
import { channelIds, discordId } from "../../lib/policy.ts";
import { wireNull } from "../../lib/wire.ts";
import { exa, searchRequest, organizerWebSearch } from "../lib/search.ts";

const search = webSearch({
  provider: "exa",
  providerOptions: { exa },
});

function allowed({ session, turn }: DynamicContext, parent: string) {
  const caller = session.auth.current;
  const privateRooms = channelIds.safeParse(process.env.ORGANIZER_CHANNEL_IDS ?? "").data;
  return (
    turn?.status === "running" &&
    !session.parent &&
    !session.schedule &&
    !!caller &&
    caller.attributes.organizer === "false" &&
    caller.attributes.staff !== "true" &&
    !!privateRooms &&
    caller.attributes.channelId === parent &&
    !privateRooms.includes(parent) &&
    sessionCapability(session.auth, "public.read")
  );
}

/** Share only this turn's Discord snapshot across the audience and member checks. */
export async function discoverSearch(ctx: DynamicContext, read: DiscordReader = discordRead) {
  const { session, turn } = ctx;
  const actor = session.auth.current;
  const parent = discordId.safeParse(actor?.attributes.channelId).data;
  if (turn?.status === "running" && searchRequest(session, turn.metadata))
    return organizerWebSearch;
  if (!turn || !actor || !parent || !allowed(ctx, parent)) return wireNull;
  const eligible = await ctx.memo(
    [turn.id, actor.principalId, parent, actor.attributes.threadId],
    async ({ abortSignal }) => {
      if (abortSignal.aborted) return false;
      const snapshot = discordSnapshot(read);
      return (
        (await recheckCapability(actor, "public.read", snapshot)) &&
        (await audienceCheck(parent, snapshot)) &&
        !abortSignal.aborted
      );
    },
  );
  return eligible && allowed(ctx, parent) ? search : wireNull;
}

export default defineDynamic((ctx) =>
  process.env.EXA_API_KEY?.trim() ? wireNull : discoverSearch(ctx),
);
