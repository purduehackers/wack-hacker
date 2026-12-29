import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { readCommunity } from "../../site.ts";

export const get_community_progress = defineTool({
  description:
    "Community-wide Commit Overflow progress: projects, builder-days toward the shared goal, total updates, badges earned and per-day activity so far.",
  access: { risk: "read" },
  requires: "COMMIT_OVERFLOW_SECRET",
  input: z.strictObject({}),
  execute: (_input, ctx) =>
    Result.gen(async function* () {
      const community = yield* Result.await(
        readCommunity(AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(15_000)])),
      );
      return Result.ok({
        ok: true,
        ...community,
        goalPercent: Math.min(100, Math.round((community.builderDays / community.goal) * 100)),
        activity: community.activity.filter((d) => d.day <= community.today),
      } as const);
    }),
});
