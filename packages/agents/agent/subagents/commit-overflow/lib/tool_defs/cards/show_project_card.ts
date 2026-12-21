import { avatarUrl, projectEmbed, seasonDay } from "@repo/shared/commit-overflow/card";
import { z } from "zod";

import { pfpInputSchema } from "../../../../../lib/commit-overflow/avatar.ts";
import { queueEmbed } from "../../../../../lib/discord/embeds.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import {
  NOT_IN_DISCORD,
  UNKNOWN_MEMBER,
  inDiscord,
  resolveMember,
  toolContext,
} from "../../context.ts";
import { readProfile } from "../../site.ts";

export const show_project_card = defineTool({
  description:
    "Show a member's Commit Overflow card as a Discord embed under the reply: project title and description, badge progress, streaks, update count, a one-line activity graph for the season and their latest update, linked to their page.",
  access: { risk: "read", minRole: "public" },
  requires: ["COMMIT_OVERFLOW_SECRET", "DISCORD_BOT_TOKEN"],
  input: z.strictObject({ member: pfpInputSchema.shape.member }),
  execute: async ({ member }, ctx) => {
    const c = toolContext(ctx);
    if (!inDiscord(c)) return NOT_IN_DISCORD;
    // Embeds ride on the Discord dispatch. Without one there is no reply to show them on.
    const dispatchId = z
      .string()
      .min(1)
      .safeParse(ctx.session.auth.current?.attributes.discordDispatchId).data;
    if (dispatchId === undefined) return NOT_IN_DISCORD;
    const user = await resolveMember(member, c);
    if (!user) return UNKNOWN_MEMBER;
    const profile = await readProfile(user.id, c.signal);
    if (!profile) {
      return {
        ok: false,
        error: `${user.username} has no Commit Overflow project this season.`,
      } as const;
    }
    const queued = await queueEmbed(
      c.redis,
      dispatchId,
      ctx.callId,
      projectEmbed(profile, avatarUrl(user)),
    );
    if (!queued) {
      return {
        ok: false,
        error: "This reply already has ten cards. Show the rest in another message.",
      } as const;
    }
    return {
      ok: true,
      handle: profile.handle,
      title: profile.title,
      badge: `${profile.stats.total}/${profile.goal} days`,
      season: seasonDay(profile),
      page: profile.page,
      delivery: "Shown as an embed under the final Discord reply",
    } as const;
  },
});
