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
import {
  fetchThread,
  findProjectThread,
  messageLink,
  ownerPosts,
  postSummary,
  seasonThread,
} from "../../discord.ts";
import { readProfile } from "../../site.ts";

export const list_updates = defineTool({
  description:
    "List a member's latest posts in their Commit Overflow project thread, newest first, with links and whether each is marked 🟩, saved by Wack Hacker, or published (✅). Use it to find the post to save or unsave.",
  access: { risk: "read" },
  requires: "DISCORD_BOT_TOKEN",
  input: z.strictObject({
    member: pfpInputSchema.shape.member,
    limit: z.int().min(1).max(25).default(10).describe("How many posts to return, newest first."),
  }),
  execute: async ({ member, limit }, ctx) => {
    const c = toolContext(ctx);
    if (!inDiscord(c)) return NOT_IN_DISCORD;
    const user = await resolveMember(member, c);
    if (!user) return UNKNOWN_MEMBER;
    // The site knows the thread once it has synced. Before that, search the forum.
    const known = await readProfile(user.id, c.signal).catch(() => undefined);
    const listed = known ? await fetchThread(c.rest, known.thread, c.signal) : undefined;
    const thread =
      listed && seasonThread(listed) && listed.owner_id === user.id
        ? listed
        : await findProjectThread(c.rest, user.id, c.requester.channel, c.signal);
    if (!thread) {
      return {
        ok: true,
        found: false,
        member: user.username,
        hint: "No Commit Overflow thread found.",
      } as const;
    }
    const latest = await ownerPosts(c.rest, thread, c.signal, {
      limit,
      exclude: c.requester.requestMessage,
    });
    return {
      ok: true,
      found: true,
      thread: thread.name,
      threadUrl: messageLink(thread.id),
      archived: thread.thread_metadata?.archived ?? false,
      posts: latest.map((update) => postSummary(thread, update)),
    } as const;
  },
});
