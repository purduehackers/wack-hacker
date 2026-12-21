import { revokeSave } from "@repo/shared/commit-overflow";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { NOT_IN_DISCORD, inDiscord, toolContext } from "../../context.ts";
import {
  markerEmojis,
  markerUsers,
  postSummary,
  reactionState,
  removeOwnMarker,
  removeUserMarker,
} from "../../discord.ts";
import { authorize, findTarget } from "../../saving.ts";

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
  execute: async ({ message }, ctx) => {
    const c = toolContext(ctx, 30_000);
    if (!inDiscord(c)) return NOT_IN_DISCORD;
    const target = await findTarget(c, message, (candidates) =>
      candidates.find((candidate) => {
        const state = reactionState(candidate);
        return state.marked || state.published;
      }),
    );
    if ("ok" in target) return target;
    const denied = await authorize(c, target);
    if (denied) return denied;
    const { thread, message: update } = target;
    const summary = postSummary(thread, update);
    if (!summary.marked) {
      // Without a marker the bot already withdraws the post on its next sync.
      return { ok: true, status: "not_marked", post: summary } as const;
    }

    // Revoke first, so the bot stops honoring Wack Hacker's marker even if removal fails.
    await revokeSave(c.redis, update.id);
    if (summary.savedByAgent) await removeOwnMarker(c.rest, thread.id, update.id);
    const remaining = new Set<string>();
    for (const emoji of markerEmojis(update)) {
      for (const user of await markerUsers(c.rest, thread.id, update.id, emoji, c.signal)) {
        if (!(await removeUserMarker(c.rest, thread.id, update.id, emoji, user))) {
          remaining.add(user);
        }
      }
    }
    return {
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
    } as const;
  },
});
