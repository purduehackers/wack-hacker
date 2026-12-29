/**
 * @fileoverview Suggest CMS events within Discord's three-second deadline.
 *
 * A short local cache absorbs bursts of keystrokes. Redis shares the list across instances.
 * If a refresh takes too long, the picker can use the last list.
 * The command checks the slug against the CMS, so organizers can enter new slugs directly.
 */

import { Result } from "better-result";
import { z } from "zod";

import { messageOf, tagOf, Transient } from "../../shared/core/errors.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";
import type { Reporter } from "../core/result/observe.ts";
import { TIME_ZONE } from "../utils/dates.ts";
import type { CmsClient, CmsEventSummary } from "./cms.ts";

const CACHE_KEY = "cms:events:v1";
const CACHE_TTL_SECONDS = 10 * 60;
/** How long a loaded list serves keystrokes without touching Redis. */
const MEMO_MS = 60_000;
/** Give the CMS time to recover after a failure. */
const COOLDOWN_MS = 30_000;
/** Well inside Discord's three-second autocomplete deadline. */
const FETCH_BUDGET_MS = 2_000;
/** A refresh can finish after this deadline and serve the next keystroke. */
const ANSWER_BUDGET_MS = 1_200;
/** Discord's cap on autocomplete choices. */
const SUGGESTION_LIMIT = 25;
/** Discord's cap on a choice's display name. */
const CHOICE_NAME_LIMIT = 100;

const summarySchema = z.strictObject({
  id: z.union([z.string(), z.number()]),
  slug: z.string().min(1),
  name: z.string(),
  start: z.string().optional(),
  published: z.boolean().optional(),
});
const cacheSchema = z.array(summarySchema);

/** Keep missing optional fields absent from the event summary. */
function summaryOf(row: z.output<typeof summarySchema>): CmsEventSummary {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    ...(row.start !== undefined && { start: row.start }),
    ...(row.published !== undefined && { published: row.published }),
  };
}

const startFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  month: "short",
  day: "numeric",
  year: "numeric",
});

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

/** Dates distinguish recurring events. Only an explicit false publication flag marks a draft. */
export function describeEvent(event: CmsEventSummary): string {
  const start = event.start === undefined ? Number.NaN : Date.parse(event.start);
  const date = Number.isNaN(start) ? "" : ` — ${startFormatter.format(start)}`;
  const draft = (event.published ?? true) ? "" : " (draft)";
  return truncate(`${event.name}${date}${draft}`, CHOICE_NAME_LIMIT);
}

/** Sort most recent events first and events without dates last. */
function byStartDescending(left: CmsEventSummary, right: CmsEventSummary): number {
  const leftStart = left.start ?? "";
  const rightStart = right.start ?? "";
  if (leftStart === rightStart) return left.name.localeCompare(right.name);
  return leftStart < rightStart ? 1 : -1;
}

/**
 * Show recent events for an empty query. Prefer prefixes, then word starts, then fragments.
 * This places "Sound Galaxy Workshop" ahead of "Metagalaxy" for a search for "galaxy".
 */
export function rankEvents(
  catalog: readonly CmsEventSummary[],
  query: string,
  limit: number = SUGGESTION_LIMIT,
): readonly CmsEventSummary[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...catalog].sort(byStartDescending).slice(0, limit);

  return catalog
    .flatMap((event) => {
      const name = event.name.toLowerCase();
      const slug = event.slug.toLowerCase();
      if (name.startsWith(needle) || slug.startsWith(needle)) return [{ event, rank: 0 }];
      if (name.split(/[\s-]+/).some((word) => word.startsWith(needle))) return [{ event, rank: 1 }];
      if (name.includes(needle) || slug.includes(needle)) return [{ event, rank: 2 }];
      return [];
    })
    .sort((left, right) =>
      left.rank === right.rank
        ? byStartDescending(left.event, right.event)
        : left.rank - right.rank,
    )
    .slice(0, limit)
    .map((scored) => scored.event);
}

export interface EventDirectory {
  /** A failed refresh leaves previous suggestions available. */
  readonly suggest: (query: string) => Promise<readonly CmsEventSummary[]>;
}

/** Share a single refresh across all commands that use this directory. */
export function createEventDirectory(deps: {
  readonly cms: Pick<CmsClient, "listEvents">;
  readonly redis: Pick<RedisClient, "get" | "set">;
  readonly reporter: Reporter;
}): EventDirectory {
  let cached: readonly CmsEventSummary[] | undefined;
  let freshUntil = 0;
  let cooldownUntil = 0;
  let inFlight: Promise<readonly CmsEventSummary[]> | undefined;

  const report = (op: "cms.events.refresh" | "cms.events.cache", error: unknown): void => {
    deps.reporter.emit({
      op,
      status: "error",
      errorTag: tagOf(error),
      errorMessage: messageOf(error),
    });
  };

  const adopt = (events: readonly CmsEventSummary[]): readonly CmsEventSummary[] => {
    cached = events;
    freshUntil = Date.now() + MEMO_MS;
    return events;
  };

  const refresh = async (): Promise<readonly CmsEventSummary[]> => {
    const stored = await Result.tryPromise({
      try: () => deps.redis.get(CACHE_KEY),
      catch: (cause) => new Transient({ operation: "read event cache", detail: messageOf(cause) }),
    });
    if (Result.isError(stored)) {
      report("cms.events.cache", stored.error);
    } else {
      // A new cache format can replace old records during a rollout.
      const parsed = cacheSchema.safeParse(stored.value);
      if (parsed.success) return adopt(parsed.data.map(summaryOf));
    }

    const listed = await deps.cms.listEvents(AbortSignal.timeout(FETCH_BUDGET_MS));
    if (Result.isError(listed)) {
      cooldownUntil = Date.now() + COOLDOWN_MS;
      report("cms.events.refresh", listed.error);
      return cached ?? [];
    }

    const written = await Result.tryPromise({
      try: () => deps.redis.set(CACHE_KEY, listed.value, { ex: CACHE_TTL_SECONDS }),
      catch: (cause) => new Transient({ operation: "write event cache", detail: messageOf(cause) }),
    });
    if (Result.isError(written)) report("cms.events.cache", written.error);
    return adopt(listed.value);
  };

  const load = async (): Promise<readonly CmsEventSummary[]> => {
    const now = Date.now();
    if (cached !== undefined && now < freshUntil) return cached;
    if (now < cooldownUntil) return cached ?? [];

    inFlight ??= refresh().finally(() => {
      inFlight = undefined;
    });

    const answered = await Promise.race([
      inFlight,
      new Promise<undefined>((resolve) => {
        setTimeout(resolve, ANSWER_BUDGET_MS);
      }),
    ]);
    return answered ?? cached ?? [];
  };

  return { suggest: async (query) => rankEvents(await load(), query) };
}
