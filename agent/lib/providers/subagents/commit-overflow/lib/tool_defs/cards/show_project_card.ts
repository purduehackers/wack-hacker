import { Result } from "better-result";
import { z } from "zod";

import {
  avatarUrl,
  projectEmbed,
  seasonDay,
} from "../../../../../../../../shared/core/commit-overflow-card.ts";
import { InvalidInput, NotFound } from "../../../../../../../../shared/core/errors.ts";
import { queueEmbed } from "../../../../../../../../shared/embed-queue.ts";
import { pfpInputSchema } from "../../../../../lib/commit-overflow/avatar.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { NOT_IN_DISCORD, resolveMember, toolContext } from "../../context.ts";
import { readProfile } from "../../site.ts";

export const show_project_card = defineTool({
  description:
    "Show a member's Commit Overflow profile card as a Discord embed under the reply: total commits, commit days, and current and longest streaks.",
  access: { risk: "read", minRole: "public" },
  requires: ["COMMIT_OVERFLOW_SECRET", "DISCORD_BOT_TOKEN"],
  input: z.strictObject({ member: pfpInputSchema.shape.member }),
  execute: ({ member }, ctx) =>
    Result.gen(async function* () {
      const c = yield* toolContext(ctx);
      const dispatchId = z
        .string()
        .min(1)
        .safeParse(ctx.session.auth.current?.attributes.discordDispatchId).data;
      if (dispatchId === undefined) return Result.err(NOT_IN_DISCORD);
      const user = yield* Result.await(resolveMember(member, c));
      const profile = yield* Result.await(readProfile(user.id, c.signal));
      if (!profile) {
        return Result.err(
          new NotFound({ kind: "Commit Overflow project this season", id: user.username }),
        );
      }
      const queued = yield* Result.await(
        queueEmbed(
          c.redis,
          dispatchId,
          ctx.callId,
          projectEmbed(profile, { name: user.username, iconUrl: avatarUrl(user) }),
        ),
      );
      if (!queued) {
        return Result.err(
          new InvalidInput({
            subject: "Discord reply",
            issues: ["This reply already has ten cards. Show the rest in another message."],
          }),
        );
      }
      return Result.ok({
        ok: true,
        handle: profile.handle,
        title: profile.title,
        badge: `${profile.stats.total}/${profile.goal} days`,
        season: seasonDay(profile),
        page: profile.page,
        delivery: "Shown as an embed under the final Discord reply",
      } as const);
    }),
});
