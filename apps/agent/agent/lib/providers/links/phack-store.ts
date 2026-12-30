/** @fileoverview Preserve the first short-link attempt across commands, organizers and gateway restarts. */

import { createHash } from "node:crypto";

import type { RedisClient } from "@wack/io/redis.ts";
import { z } from "zod";

import { PHACK_SLUG_PATTERN } from "./phack.ts";

export type LinkRedis = Pick<RedisClient, "eval">;
const entry = z.strictObject({
  slug: z.string().regex(PHACK_SLUG_PATTERN),
  destination: z.string().regex(/^[0-9a-f]{64}$/u),
  automatic: z.boolean(),
  owner: z.uuid(),
  state: z.enum(["claimed", "unknown", "confirmed"]),
});
type Entry = z.output<typeof entry>;
const claimResult = z.tuple([z.literal([0, 1]), entry]);

/** Never store a URL, bearer token or command text in Redis. */
function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** Fixed and automatic requests share the slug lock. Automatic requests also pin the destination. */
function keys(origin: string, record: Entry) {
  const prefix = "community:{phack:" + digest(origin) + "}:";
  const slug = prefix + "slug:" + record.slug.toLowerCase();
  return record.automatic ? [prefix + "auto:" + record.destination, slug] : [slug];
}

// The automatic key comes first, so a duplicate with a new random candidate sees the original slug.
const reserve = `
for _, key in ipairs(KEYS) do
  local existing = redis.call('GET', key)
  if existing then return {0, existing} end
end
for _, key in ipairs(KEYS) do redis.call('SET', key, ARGV[1]) end
return {1, ARGV[1]}`;

/** A missing reservation acknowledgement never gives permission to send. */
export async function claimLink(
  redis: LinkRedis,
  origin: string,
  slug: string,
  destination: string,
  automatic: boolean,
) {
  const proposed = entry.parse({
    slug,
    automatic,
    destination: digest(destination),
    owner: crypto.randomUUID(),
    state: "claimed",
  });
  const result = await redis.eval(reserve, keys(origin, proposed), [JSON.stringify(proposed)]);
  const [fresh, record] = claimResult.parse(result);
  return {
    record,
    dispatch:
      fresh === 1 &&
      record.owner === proposed.owner &&
      record.slug === slug &&
      record.destination === proposed.destination &&
      record.automatic === automatic &&
      record.state === "claimed",
    matches: record.destination === proposed.destination,
  };
}

// A late response cannot overwrite a receipt verified by a second worker. Only a definitive
// rejection releases a claim. A crash or uncertain outcome survives until positive evidence.
const settle = `
for _, key in ipairs(KEYS) do
  local stored = redis.call('GET', key)
  if not stored then return 0 end
  local prior = cjson.decode(stored)
  if prior.owner ~= ARGV[1] then return 0 end
  if prior.state == 'confirmed' then return 1 end
end
for _, key in ipairs(KEYS) do
  if ARGV[2] == 'rejected' then redis.call('DEL', key)
  elseif ARGV[2] == 'confirmed' then redis.call('SET', key, ARGV[3], 'EX', ARGV[4])
  else redis.call('SET', key, ARGV[3]) end
end
return 1`;

/** Keep verified receipts for the same fourteen days as community schedule claims. */
export async function settleLink(
  redis: LinkRedis,
  origin: string,
  record: Entry,
  state: "rejected" | "confirmed" | "unknown",
) {
  const stored = await redis.eval(settle, keys(origin, record), [
    record.owner,
    state,
    JSON.stringify({ ...record, state }),
    14 * 86_400,
  ]);
  return stored === 1;
}
