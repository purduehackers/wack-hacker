import { InvalidInput, RecoveryRequired, retryAfterMs } from "@repo/shared/errors";
import { Result } from "better-result";

import type { SocialLease, SocialState } from "./store.ts";
import type { SocialPost, SocialResult, SocialSource } from "./types.ts";

const OVERLAP_MS = 7 * 24 * 60 * 60 * 1_000;

function sortedPosts(entries: readonly SocialPost[]): SocialPost[] {
  const unique = new Map(entries.map((post) => [post.id, post]));
  return [...unique.values()].sort(
    (left, right) => Date.parse(left.publishedAt) - Date.parse(right.publishedAt),
  );
}

/** Require a baseline so a missing Redis key cannot replay old posts. */
export async function requireSocialState(
  source: SocialSource,
  lease: SocialLease,
): SocialResult<SocialState> {
  const state = await lease.load();
  if (Result.isError(state)) return state;
  if (state.value === undefined) {
    return Result.err(
      new RecoveryRequired({
        operation: `${source.id} polling`,
        detail: "source has no baseline",
        remediation: "restore the initialized source state from backup",
      }),
    );
  }
  return Result.ok(state.value);
}

/** Queue admission and the polling checkpoint commit in one fenced Redis write. */
export async function pollSocialSource(
  source: SocialSource,
  lease: SocialLease,
  now = Date.now(),
): SocialResult {
  const loaded = await requireSocialState(source, lease);
  if (Result.isError(loaded)) return loaded;
  const state = loaded.value;
  if (state.pollRetryAt > now) return Result.ok(undefined);
  const since = new Date(Math.max(state.baselineAt, state.checkedAt - OVERLAP_MS));
  const read = await source.read(since);
  if (Result.isError(read)) {
    const pollRetryAt = now + (retryAfterMs(read.error) ?? 5 * 60_000);
    const saved = await lease.save({ ...state, pollRetryAt });
    if (Result.isError(saved)) return saved;
    return read;
  }
  const entries = sortedPosts(read.value);
  const known = new Set(state.knownIds);
  const pending = [...state.pending];
  const oldest = entries[0];
  if (
    source.history === "window" &&
    oldest !== undefined &&
    Date.parse(oldest.publishedAt) > state.checkedAt &&
    !entries.some((entry) => known.has(entry.id))
  ) {
    return Result.err(
      new RecoveryRequired({
        operation: `${source.id} polling`,
        detail: "the feed no longer overlaps the last successful check",
        remediation: "recover missed posts and repair the checkpoint before resuming",
      }),
    );
  }
  for (const post of entries) {
    const published = Date.parse(post.publishedAt);
    if (published > now + 5 * 60_000) {
      return Result.err(
        new InvalidInput({
          subject: `${source.id} post`,
          issues: ["publication time is in the future"],
        }),
      );
    }
    if (known.has(post.id)) continue;
    known.add(post.id);
    // Old content reappearing in a feed cannot become a new announcement.
    if (published < state.baselineAt) continue;
    pending.push({ post, attempts: 0, retryAt: now });
  }
  return lease.save({ ...state, pending, knownIds: [...known], checkedAt: now, pollRetryAt: 0 });
}
