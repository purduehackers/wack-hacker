import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { toolContext } from "../../context.ts";
import { awaitAcceptance, postSummary, reactionState } from "../../discord.ts";
import { afterSeason, findTarget, saveMarker } from "../../saving.ts";

export const save_post = defineTool({
  description:
    "Publish a Commit Overflow update to the site by reacting 🟩 as Wack Hacker on the owner's behalf, then wait briefly for the bot's ✅. Only the thread owner or an organizer may ask. Omit `message` to save the owner's newest unmarked update in the current project thread.",
  access: { risk: "write", minRole: "public" },
  requires: "DISCORD_BOT_TOKEN",
  input: z.strictObject({
    message: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("A Discord link to the post, or its ID when asking from inside that thread."),
  }),
  execute: ({ message }, ctx) =>
    Result.gen(async function* () {
      const c = yield* toolContext(ctx, 30_000);
      const target = yield* Result.await(
        findTarget(c, message, (candidates) =>
          candidates.find((candidate) => {
            const state = reactionState(candidate);
            return !state.marked && !state.published;
          }),
        ),
      );
      const { thread, message: update } = target;
      const summary = postSummary(thread, update);
      if (summary.published)
        return Result.ok({ ok: true, status: "already_published", post: summary } as const);

      yield* Result.await(saveMarker(c.redis, c.rest, c.requester.id, target));
      const late = afterSeason(update);
      const published =
        !late && (yield* Result.await(awaitAcceptance(c.rest, thread.id, update.id, c.signal)));
      const post = { ...summary, marked: true, savedByAgent: true, published };
      if (published) return Result.ok({ ok: true, status: "published", post } as const);
      const note = late
        ? "Posted after the season ended at 6 am ET on Jan 12, so the site will not count it."
        : "Marked 🟩. The bot adds ✅ when the site accepts it, which can take a minute. Check again with list_updates before saying it is live.";
      return Result.ok({ ok: true, status: "pending", post, note } as const);
    }),
});
