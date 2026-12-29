/**
 * Public and private archives page by timestamp. Joined private archives page by thread ID.
 * Both cursors must move backward so a repeated page cannot keep the tool running.
 */

import { makeURLSearchParams, type REST, type RouteLike } from "@discordjs/rest";
import { Result } from "better-result";
import type { RESTGetAPIChannelThreadsArchivedQuery } from "discord-api-types/v10";
import { z } from "zod";

import type { UpstreamError } from "../../../../../../shared/core/errors.ts";
import { threadSchema, type ThreadResult } from "./channels.ts";
import { discordResponse, malformedDiscordResponse } from "./response.ts";

const ARCHIVED_THREAD_PAGE_LIMIT = 100;
const MAX_ARCHIVED_THREAD_PAGES = 100;
const archivePageSchema = z.object({ threads: z.array(threadSchema), has_more: z.boolean() });

type ArchiveCursorKind = "archive-timestamp" | "thread-snowflake";

function cursorAdvanced(kind: ArchiveCursorKind, next: string, previous: string): boolean {
  // Compare the 17–20 digit IDs at equal width because Number loses precision.
  if (kind === "thread-snowflake") return next.padStart(20, "0") < previous.padStart(20, "0");
  return Date.parse(next) < Date.parse(previous);
}

/** Return the complete archive or a failure if Discord does not finish within the page limit. */
export async function archivedThreadPages(
  rest: REST,
  route: RouteLike,
  endpoint: string,
  cursorKind: ArchiveCursorKind,
): Promise<Result<ThreadResult[], UpstreamError>> {
  const found: ThreadResult[] = [];
  const query: RESTGetAPIChannelThreadsArchivedQuery = { limit: ARCHIVED_THREAD_PAGE_LIMIT };
  for (let pageNumber = 0; pageNumber < MAX_ARCHIVED_THREAD_PAGES; pageNumber += 1) {
    const page = discordResponse(
      archivePageSchema,
      await rest.get(route, { query: makeURLSearchParams(query) }),
      endpoint,
    );
    if (Result.isError(page)) return Result.err(page.error);
    const { threads, has_more } = page.value;
    found.push(...threads);
    if (!has_more) return Result.ok(found);
    const lastThread = threads.at(-1);
    const next =
      cursorKind === "thread-snowflake"
        ? lastThread?.id
        : lastThread?.thread_metadata?.archive_timestamp;
    if (
      next === undefined ||
      (query.before !== undefined && !cursorAdvanced(cursorKind, next, query.before))
    ) {
      return Result.err(malformedDiscordResponse(`${endpoint} pagination cursor`));
    }
    query.before = next;
  }
  return Result.err(malformedDiscordResponse(`${endpoint} pagination did not terminate`));
}
