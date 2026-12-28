import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { toolContext } from "../../context.ts";
import {
  markerEmojis,
  markerUsers,
  postSummary,
  reactionState,
  removeOwnMarker,
  removeUserMarker,
} from "../../discord.ts";
import { findTarget, withdrawGrant } from "../../saving.ts";

export const unsave_post = defineTool({
  description:
    "Take a Commit Overflow update off the site by removing every 🟩 on it: Wack Hacker's own and, where Discord allows, other members'. Only the thread owner or an organizer may ask. Omit `message` to unsave the newest marked update in the current project thread.",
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
            return state.marked || state.published;
          }),
        ),
      );
      const { thread, message: update } = target;
      const summary = postSummary(thread, update);
      if (!summary.marked) {
        // Without a marker the bot already withdraws the post on its next sync.
        return Result.ok({ ok: true, status: "not_marked", post: summary } as const);
      }
      yield* Result.await(withdrawGrant(c.redis, update.id));
      if (summary.savedByAgent) yield* Result.await(removeOwnMarker(c.rest, thread.id, update.id));
      const remaining = new Set<string>();
      for (const emoji of markerEmojis(update)) {
        const reactors = yield* Result.await(
          markerUsers(c.rest, thread.id, update.id, emoji, c.signal),
        );
        for (const user of reactors) {
          const removed = yield* Result.await(
            removeUserMarker(c.rest, thread.id, update.id, emoji, user),
          );
          if (!removed) remaining.add(user);
        }
      }
      return Result.ok({
        ok: true,
        status: remaining.size > 0 ? "still_marked" : "unsaved",
        post: { ...summary, marked: remaining.size > 0, savedByAgent: false },
        ...(remaining.size > 0
          ? {
              stillMarkedBy: [...remaining].map((id) => `<@${id}>`),
              note: "Wack Hacker cannot remove other members' reactions here. They need to remove their own 🟩.",
            }
          : {
              note: "The bot removes ✅ and withdraws the post from the site on its next sync.",
            }),
      } as const);
    }),
});
