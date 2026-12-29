/**
 * The wire protocol and durable records use the same named string formats.
 * Zod includes the format name in errors, and callers can use `safeParse`
 * to check individual values.
 *
 * Keep the exact length and case rules for compatibility with existing records.
 */

import { z } from "zod";

/** Accept only numeric strings in the expected range of snowflake lengths. */
export const discordSnowflake = z.stringFormat("discord-snowflake", /^\d{17,20}$/u);

/** Preserve the provider's request ID from the question through both answer receipts. */
export const inputRequestId = z.string().min(1).max(512);

/** W3C trace context persisted through the durable Redis handoff. */
export const traceparent = z.stringFormat(
  "w3c-traceparent",
  /^(?!ff)[0-9a-f]{2}-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/u,
);

/**
 * A 22-character base64url identifier the agent mints by truncating a sha256:
 * schedule occurrences and authorization affordances both use this shape. Not
 * `z.nanoid()`, which is 21 characters.
 */
export const shortId = z.stringFormat("short-id", /^[A-Za-z0-9_-]{22}$/u);

/** 16-character base64url digest of one rendered Discord message body. */
export const contentHash = z.stringFormat("content-hash", /^[A-Za-z0-9_-]{16}$/u);

/**
 * Require an immutable container digest in lowercase hex.
 * Zod's built-in SHA-256 format also accepts uppercase letters.
 */
export const digestPinnedImage = z.stringFormat("digest-pinned-image", /@sha256:[a-f0-9]{64}$/u);

/** The release pipeline's own registry, spelled out in full for CLI arguments. */
export const vcrDigestImage = z.stringFormat(
  "vcr-digest-image",
  /^vcr\.vercel\.com\/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/u,
);
