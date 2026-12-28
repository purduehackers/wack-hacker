import { z } from "zod";

import { InvalidInput } from "../../errors.ts";
import { stored } from "../../json.ts";
import type { RedisClient } from "../../redis/client.ts";
import { Result } from "../../result/index.ts";
import { executionKey, dispatchExecutionKey } from "../keys.ts";
import { executionBindingSchema } from "../records/execution.ts";

// Redis decodes both a missing key and stored JSON null as null. Preserve that distinction for routing.
const READ_OWNER = `
local raw = redis.call("GET", KEYS[1])
if raw then return {raw} end
return {}
`;

/** Only an absent key can authorize selection of a new deployment. */
export async function readOwnership<S extends z.ZodType>(
  redis: Pick<RedisClient, "eval">,
  schema: S,
  subject: string,
  key: string,
): Promise<Result<z.output<S> | undefined, InvalidInput>> {
  const raw = await redis.eval(READ_OWNER, [key], []);
  const record = z.array(stored(schema)).max(1).safeParse(raw);
  if (record.success) return Result.ok(record.data[0]);
  return Result.err(new InvalidInput({ subject, issues: ["Unreadable ownership record"] }));
}

/** Identify the deployment that owns a conversation or a specific historical dispatch. */
export class ExecutionReader {
  private readonly redis: Pick<RedisClient, "eval">;

  constructor(redis: Pick<RedisClient, "eval">) {
    this.redis = redis;
  }

  /** A new continuation can have no binding until the first successful deployment probe. */
  async read(continuationKey: string) {
    return readOwnership(
      this.redis,
      executionBindingSchema,
      "conversation execution binding",
      executionKey(continuationKey),
    );
  }

  /** Read the original dispatch snapshot, even after the conversation starts another session. */
  async dispatch(dispatchId: string) {
    return readOwnership(
      this.redis,
      executionBindingSchema,
      "dispatch execution binding",
      dispatchExecutionKey(dispatchId),
    );
  }
}
