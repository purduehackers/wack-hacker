import { Result } from "better-result";
import { json, z } from "zod";

import type { KnownError } from "../../../../../../shared/core/errors.ts";
import { InvalidInput, UpstreamError } from "../../../../../../shared/core/errors.ts";
import type { BufferResult } from "./results.ts";

const pageSchema = z.object({
  edges: z.array(json()).nullish(),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
});

/** Preserve partial pages and mark datasets incomplete if the query hits its limit or returns errors. */
export async function paginateBuffer(
  args: Readonly<Record<string, z.JSONType>>,
  maxPages: number,
  fetchPage: (
    variables: Readonly<Record<string, z.JSONType>>,
  ) => Promise<Result<BufferResult, KnownError>>,
) {
  let variables = args;
  const pages: BufferResult[] = [];
  const visited = new Set<string>();
  const initialCursor = z.string().safeParse(args.after);
  if (initialCursor.success) visited.add(initialCursor.data);
  let complete = false;
  for (let index = 0; index < maxPages; index += 1) {
    const response = await fetchPage(variables);
    if (Result.isError(response)) return Result.err(response.error);
    const result = response.value;
    pages.push(result);
    if (!result.ok) break;
    const segment = pageSchema.safeParse(result.data);
    if (!segment.success || !segment.data.pageInfo.hasNextPage) {
      complete = true;
      break;
    }
    const cursor = segment.data.pageInfo.endCursor;
    if (!cursor || visited.has(cursor))
      return Result.err(
        new UpstreamError({
          service: "Buffer",
          status: 200,
          detail: "Buffer pagination did not advance",
        }),
      );
    visited.add(cursor);
    variables = { ...args, after: cursor };
  }
  const last = pages.at(-1);
  if (last === undefined)
    return Result.err(
      new InvalidInput({ subject: "maxPages", issues: ["Request at least one Buffer page"] }),
    );
  return Result.ok({
    ok: last.ok,
    operation: last.operation,
    pages,
    complete,
  });
}
