import { z } from "zod";

import { pfpInputSchema } from "../../../../../lib/commit-overflow/avatar.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import {
  NOT_IN_DISCORD,
  UNKNOWN_MEMBER,
  inDiscord,
  resolveMember,
  toolContext,
} from "../../context.ts";
import { FORUM, messageLink } from "../../discord.ts";
import { readProfile } from "../../site.ts";

export const get_project = defineTool({
  description:
    "Look up a member's Commit Overflow project: title, description, links, badge progress, streaks, the season days they posted on and their latest published updates.",
  access: { risk: "read" },
  requires: ["COMMIT_OVERFLOW_SECRET", "DISCORD_BOT_TOKEN"],
  input: z.strictObject({ member: pfpInputSchema.shape.member }),
  execute: async ({ member }, ctx) => {
    const c = toolContext(ctx);
    if (!inDiscord(c)) return NOT_IN_DISCORD;
    const user = await resolveMember(member, c);
    if (!user) return UNKNOWN_MEMBER;
    const profile = await readProfile(user.id, c.signal);
    if (!profile) {
      return {
        ok: true,
        found: false,
        member: user.username,
        hint: "They have no Commit Overflow project this season. Starting a thread in the forum creates one.",
        forum: messageLink(FORUM),
      } as const;
    }
    return {
      ok: true,
      found: true,
      season: profile.season,
      handle: profile.handle,
      displayName: profile.displayName,
      title: profile.title,
      description: profile.description,
      url: profile.url,
      page: profile.page,
      threadUrl: profile.threadUrl,
      cover: profile.cover,
      start: profile.start,
      end: profile.end,
      today: profile.today,
      stats: profile.stats,
      updates: profile.updates,
      goal: profile.goal,
      badgeEarned: profile.stats.total >= profile.goal,
      postedDays: profile.activity.filter((d) => d.updates > 0),
      recent: profile.recent,
    } as const;
  },
});
