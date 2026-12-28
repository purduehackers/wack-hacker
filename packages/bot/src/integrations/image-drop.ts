/**
 * @fileoverview Link a Discord photo thread to a batch in the CMS archive.
 *
 * Keep each drop for thirty days so late uploads and Sunday cleanup can find the batch.
 * For Hack Night, the record preserves the Friday date even when uploads continue past midnight.
 *
 * Only Hack Night can reconstruct a missing batch from the date.
 * Other threads need a record from `/image-drop` before the bot can archive photos.
 */

import { messageOf, Transient } from "@repo/shared/errors";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "better-result";
import { z } from "zod";

import { calendarDate } from "../utils/dates.ts";
import { MediaSource } from "./cms.ts";
import type { CmsEvent, MediaBatch } from "./cms.ts";

const DROP_TTL_SECONDS = 30 * 24 * 60 * 60;

const dropKey = (threadId: string) => `image-drop:${threadId}`;

/** Older bots stored the bare Hack Night slug here. */
const legacyKey = (threadId: string) => `hack-night-thread:${threadId}`;

export interface ImageDrop extends MediaBatch {
  /** Human name for the batch, used as the stem of every image's alt text. */
  readonly label: string;
  /** Uploads also appear on this CMS event when the organizer selects one. */
  readonly event?: CmsEvent;
}

const dropSchema = z
  .strictObject({
    batchId: z.string().min(1),
    source: z.enum([MediaSource.HackNight, MediaSource.Drop]),
    label: z.string().min(1),
    event: z
      .strictObject({
        id: z.union([z.string(), z.number()]),
        slug: z.string(),
        name: z.string(),
      })
      .optional(),
  })
  .transform(({ batchId, source, label, event }): ImageDrop =>
    event === undefined ? { batchId, source, label } : { batchId, source, label, event },
  );

const legacySchema = z
  .string()
  .min(1)
  .transform((batchId): ImageDrop => ({
    batchId,
    source: MediaSource.HackNight,
    label: hackNightLabel(batchId),
  }));
const storedDrop = z.union([legacySchema, dropSchema]);

/** The weekly photo thread's name, which is also how the upload handler finds it. */
export const HACK_NIGHT_THREAD_PREFIX = "Hack Night Images";

/** Use the local date in Indiana for the Hack Night batch ID. */
export function generateEventSlug(date: Date): string {
  const { year, month, day } = calendarDate(date);
  return `hack-night-${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** `Hack Night 2026-08-28`, the wording the archive's alt text has always used. */
function hackNightLabel(batchId: string): string {
  return `Hack Night ${batchId.replace(/^hack-night-/, "")}`;
}

/** The unlinked hack night drop for a date — what an unrecorded photo thread is. */
export function hackNightDrop(date: Date): ImageDrop {
  const batchId = generateEventSlug(date);
  return { batchId, source: MediaSource.HackNight, label: hackNightLabel(batchId) };
}

/** The CMS requires alt text for every upload. */
export function altTextFor(drop: ImageDrop, filename: string): string {
  return `${drop.label} photo — ${filename}`;
}

/** Narrowed to the two commands this store issues, which is also what a test needs. */
export type DropRedis = Pick<RedisClient, "get" | "set">;

export interface ImageDropStore {
  readonly set: (threadId: string, drop: ImageDrop) => Promise<Result<undefined, Transient>>;
  readonly get: (threadId: string) => Promise<Result<ImageDrop | undefined, Transient>>;
}

/** Accept current records and legacy slugs. Ignore malformed entries. */
export function decodeDrop(stored: unknown): ImageDrop | undefined {
  return storedDrop.safeParse(stored).data;
}

/** Read the legacy Hack Night key only when the thread lacks a current record. */
export function createImageDropStore(redis: DropRedis): ImageDropStore {
  return {
    set: async (threadId, drop) =>
      Result.tryPromise({
        try: async () => {
          await redis.set(dropKey(threadId), drop, { ex: DROP_TTL_SECONDS });
          return undefined;
        },
        catch: (cause) =>
          new Transient({
            operation: "store image drop",
            detail: messageOf(cause),
          }),
      }),

    get: async (threadId) =>
      Result.tryPromise({
        try: async () => {
          const stored = await redis.get(dropKey(threadId));
          if (stored !== null && stored !== undefined) return decodeDrop(stored);
          return decodeDrop(await redis.get(legacyKey(threadId)));
        },
        catch: (cause) =>
          new Transient({
            operation: "read image drop",
            detail: messageOf(cause),
          }),
      }),
  };
}

/** Use the caller's fallback batch when Redis fails or the record expires. */
export async function resolveDrop(
  store: ImageDropStore,
  threadId: string,
  fallback: ImageDrop,
): Promise<ImageDrop> {
  const lookup = await store.get(threadId);
  if (Result.isError(lookup)) return fallback;
  return lookup.value ?? fallback;
}
