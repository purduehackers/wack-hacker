import { z } from "zod";

import { fileSummary } from "./artifacts.ts";

/** Only these categories can cross the boundary. Provider text stays in the session. */
export const progress = z.strictObject({
  revision: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
  changes: z.int().nonnegative(),
  // Only the state of the latest revision can describe the requester's current instructions.
  changeState: z.enum(["recorded", "applied", "no-remaining-step"]).optional(),
  blocked: z.boolean(),
  // Older Redis snapshots have only the blocked flag.
  phase: z
    .enum([
      "queued",
      "running",
      "waiting-for-approval",
      "waiting-for-input",
      "cancellation-requested",
      "completed",
      "cancelled",
      "failed",
      "lost",
    ])
    .optional(),
  artifacts: z.array(fileSummary).max(9).optional(),
  milestones: z
    .array(
      z.strictObject({
        activity: z.enum([
          "cms",
          "discord",
          "workspace",
          "history",
          "web",
          "memory",
          "native",
          "action",
          "tool",
        ]),
        lookup: z.literal(true).optional(),
        count: z.int().nonnegative().optional(),
        state: z.enum(["planned", "started", "attempted", "confirmed", "failed", "unknown"]),
        at: z.int().nonnegative(),
      }),
    )
    .max(12),
});
export type Progress = z.output<typeof progress>;
