/** @fileoverview Treat the web as a public destination for every caller. */

import { discordSnapshot } from "@wack/discord/members.ts";
import { defineDynamic, type DynamicContext } from "eve/tools";

import { discordRead, recheckCapability, type DiscordReader } from "../../lib/access.ts";
import { discordId } from "../../lib/policy.ts";
import { wireNull } from "../../lib/wire.ts";
import { canSearch, publicWebSearch } from "../lib/search.ts";

/** Share only this turn's Discord snapshot across the audience and member checks. */
export async function discoverSearch(ctx: DynamicContext, read: DiscordReader = discordRead) {
  const { session, turn } = ctx;
  const actor = session.auth.current;
  const parent = discordId.safeParse(actor?.attributes.channelId).data;
  if (turn?.status !== "running" || !actor || !parent || !canSearch(session)) return wireNull;
  const eligible = await ctx.memo(
    [turn.id, actor.principalId, parent, actor.attributes.threadId],
    async ({ abortSignal }) => {
      if (abortSignal.aborted) return false;
      const snapshot = discordSnapshot(read);
      return (await recheckCapability(actor, "public.read", snapshot)) && !abortSignal.aborted;
    },
  );
  return eligible && canSearch(session) && session.auth.current?.principalId === actor.principalId
    ? publicWebSearch
    : wireNull;
}

export default defineDynamic((ctx) =>
  process.env.EXA_API_KEY?.trim() ? wireNull : discoverSearch(ctx),
);
