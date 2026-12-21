import { grantSave, revokeSave } from "@repo/shared/commit-overflow";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { NOT_IN_DISCORD, inDiscord, toolContext } from "../../context.ts";
import { addMarker, awaitAcceptance, postSummary, reactionState } from "../../discord.ts";
import { authorize, findTarget, seasonNote } from "../../saving.ts";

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
  execute: async ({ message }, ctx) => {
    const c = toolContext(ctx, 30_000);
    if (!inDiscord(c)) return NOT_IN_DISCORD;
    const target = await findTarget(c, message, (candidates) =>
      candidates.find((candidate) => {
        const state = reactionState(candidate);
        return !state.marked && !state.published;
      }),
    );
    if ("ok" in target) return target;
    const denied = await authorize(c, target);
    if (denied) return denied;
    const summary = postSummary(target.thread, target.message);
    if (summary.published) return { ok: true, status: "already_published", post: summary } as const;

    const { thread, message: update } = target;
    // Grant first: the bot ignores its own marker on any post without one.
    await grantSave(c.redis, update.id, {
      by: c.requester.id,
      owner: update.author.id,
      thread: thread.id,
      at: Date.now(),
    });
    try {
      await addMarker(c.rest, thread.id, update.id);
    } catch (cause) {
      await revokeSave(c.redis, update.id);
      throw cause;
    }
    const note = seasonNote(update);
    const published = note ? false : await awaitAcceptance(c.rest, thread.id, update.id, c.signal);
    return {
      ok: true,
      status: published ? "published" : "pending",
      post: { ...summary, marked: true, savedByAgent: true, published },
      ...(note
        ? { note }
        : published
          ? {}
          : {
              note: "Marked 🟩. The bot adds ✅ when the site accepts it, which can take a minute. Check again with list_updates before saying it is live.",
            }),
    } as const;
  },
});
