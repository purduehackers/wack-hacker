import { Result } from "better-result";
import { z } from "zod";

import { pfpInputSchema } from "../../../../../lib/commit-overflow/avatar.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { resolveMember, toolContext } from "../../context.ts";
import { findProjectThread, messageLink, ownerPosts, postSummary } from "../../discord.ts";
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
  execute: ({ member, limit }, ctx) =>
    Result.gen(async function* () {
      const c = yield* toolContext(ctx);
      const user = yield* Result.await(resolveMember(member, c));
      // The site can supply a thread ID. Discord remains available before the first sync.
      const profile = await readProfile(user.id, c.signal);
      const known = Result.isOk(profile) ? profile.value?.thread : undefined;
      const thread = yield* Result.await(
        findProjectThread(c.rest, user.id, [known, c.requester.channel], c.signal),
      );
      if (!thread) {
        return Result.ok({
          ok: true,
          found: false,
          member: user.username,
          hint: "No Commit Overflow thread found.",
        } as const);
      }
      const latest = yield* Result.await(
        ownerPosts(c.rest, thread, c.signal, {
          limit,
          exclude: c.requester.requestMessage,
        }),
      );
      return Result.ok({
        ok: true,
        found: true,
        thread: thread.name ?? thread.id,
        threadUrl: messageLink(thread.id),
        archived: thread.thread_metadata?.archived ?? false,
        posts: latest.map((update) => postSummary(thread, update)),
      } as const);
    }),
});
