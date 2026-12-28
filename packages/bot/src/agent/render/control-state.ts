import type { ConversationStore } from "@repo/shared/conversations";
import type { Reporter } from "@repo/shared/result/observe";
import { Result } from "better-result";

/** Keep the normal reply available if optional controls cannot load. */
export async function readTaskControl(
  reader: Pick<ConversationStore["cancellations"], "read"> | undefined,
  reporter: Reporter,
  dispatchId: string,
) {
  const result = await Result.tryPromise(async () => reader?.read(dispatchId));
  if (Result.isError(result)) {
    reporter.captureDefect(result.error.cause, {
      op: "agent.work-card.control-state",
      attributes: { dispatchId },
    });
  }
  return result.unwrapOr(undefined);
}
