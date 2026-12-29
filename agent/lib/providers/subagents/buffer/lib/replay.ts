import { Result } from "better-result";

import type { KnownError } from "../../../../../../shared/core/errors.ts";
import { RecoveryRequired, Transient } from "../../../../../../shared/core/errors.ts";
import { jsonCodec } from "../../../../../../shared/core/json.ts";
import { bufferResultSchema } from "./results.ts";
import type { BufferResult } from "./results.ts";

interface ReplayRecord {
  readonly inputHash: string;
  readonly status: string;
  readonly result: string | null;
}
export interface MutationJournal {
  readonly start: () => Promise<boolean>;
  readonly previous: () => Promise<ReplayRecord | undefined>;
  readonly finish: (result: BufferResult) => Promise<void>;
}

const receipt = jsonCodec(bufferResultSchema);

function uncertainWrite(detail: string) {
  return new RecoveryRequired({
    operation: "Buffer write",
    detail,
    remediation:
      "Re-fetch affected resources before taking another action. Do not replay this call.",
  });
}

/** Persist intent before network I/O so a crash or lost response never repeats a write. */
export async function executeOnce(
  inputHash: string,
  journal: MutationJournal,
  run: () => Promise<Result<BufferResult, KnownError>>,
): Promise<Result<BufferResult, KnownError>> {
  const start = await Result.tryPromise({
    try: journal.start,
    catch: () => new Transient({ operation: "Buffer journal", detail: "Could not record intent" }),
  });
  if (Result.isError(start)) return Result.err(start.error);
  if (!start.value) {
    const prior = await Result.tryPromise({
      try: journal.previous,
      catch: () => uncertainWrite("Could not load the previous receipt"),
    });
    if (Result.isError(prior)) return Result.err(prior.error);
    const previous = prior.value;
    if (previous && previous.inputHash !== inputHash)
      return Result.err(uncertainWrite("Buffer replay input changed"));
    if (previous?.status !== "completed")
      return Result.err(uncertainWrite("Previous Buffer write has an uncertain outcome"));
    const saved = receipt.safeParse(previous.result);
    if (!saved.success) return Result.err(uncertainWrite("Invalid Buffer receipt"));
    return Result.ok(saved.data);
  }
  const result = await run();
  if (Result.isError(result)) {
    // A timeout after Buffer accepts a mutation makes an automatic retry unsafe.
    if (Transient.is(result.error))
      return Result.err(uncertainWrite(`Uncertain outcome. ${result.error.detail}`));
    return result;
  }
  const saved = await Result.tryPromise({
    try: () => journal.finish(result.value),
    catch: () => uncertainWrite("Could not save the Buffer receipt"),
  });
  if (Result.isError(saved)) return Result.err(saved.error);
  return result;
}
