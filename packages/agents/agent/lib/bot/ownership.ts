/** @fileoverview Share sandbox ownership and deletion checks between the supervisor and admin CLI. */
export const MANAGED_TAGS = Object.freeze({
  managedBy: "wack-hacker",
  workload: "discord-bot",
});

/** Vercel accepts one tag filter. Check all tags locally before selecting a sandbox. */
export const LIST_FILTER_TAG = Object.freeze({ managedBy: MANAGED_TAGS.managedBy });

/** Require both the manager and the workload. Other workloads can share the same Vercel project. */
export function isManaged(tags: Readonly<Record<string, string>> | undefined): boolean {
  return Object.entries(MANAGED_TAGS).every(([key, value]) => tags?.[key] === value);
}

/** A stale sweep must skip missing, malformed, or newer fencing tags. */
export function withinFence(generation: string | undefined, maximum: number): boolean {
  if (generation === undefined || !/^[1-9]\d*$/u.test(generation)) return false;
  const value = Number(generation);
  return Number.isSafeInteger(value) && value <= maximum;
}
