/** @fileoverview Reuse the slash command's claim and receipt across Eve retries. */
import { Result } from "better-result";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { recheckCapability, sessionCapability } from "../../shared/access.ts";
import { createPhackLinkWriter } from "../../shared/core/phack-links.ts";
import { PHACK_RESERVED_SLUGS, PHACK_SLUG_PATTERN } from "../../shared/core/phack.ts";
import { wireNull } from "../../shared/wire.ts";
import { getRedis } from "../lib/providers/shared/redis/client.ts";
const RANDOM_SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const RANDOM_SLUG_LENGTH = 8;
const RANDOM_SLUG_ATTEMPTS = 5;
const UNBIASED_BYTE_LIMIT = 252;

const slugSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(PHACK_SLUG_PATTERN, {
    error: "Use letters, numbers, and interior hyphens only.",
  })
  .refine((slug) => !PHACK_RESERVED_SLUGS.has(slug.toLowerCase()), {
    error: "This path is reserved by the shortener.",
  });

const destinationSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .pipe(z.url({ protocol: /^https$/u, normalize: true }))
  .refine((destination) => {
    const url = URL.parse(destination);
    return url?.username === "" && url.password === "";
  }, "Destination URLs cannot contain credentials.");

export const createPhackLinkInputSchema = z.strictObject({
  slug: slugSchema
    .optional()
    .describe(
      "Optional bare, case-sensitive path after phack.rs/. Omit for a random 8-character slug.",
    ),
  destination: destinationSchema.describe("The absolute HTTPS URL this link should open"),
});

/** Stable across Eve replay, while HMAC makes each call's slug unpredictable. */
async function randomSlug(token: string, callKey: string, attempt: number): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  let slug = "";
  let block = 0;
  while (slug.length < RANDOM_SLUG_LENGTH) {
    const digest = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, encoder.encode(`${callKey}:${attempt}:${block}`)),
    );
    block += 1;
    for (const byte of digest) {
      if (byte >= UNBIASED_BYTE_LIMIT) continue;
      slug += RANDOM_SLUG_ALPHABET[byte % RANDOM_SLUG_ALPHABET.length];
      if (slug.length === RANDOM_SLUG_LENGTH) return slug;
    }
  }
  return slug;
}

const link = defineTool({
  availableInSubagents: false,
  description:
    "Create a phack.rs short link for an organizer who explicitly requested it. Existing slugs are never overwritten.",
  inputSchema: createPhackLinkInputSchema,
  async execute(input, ctx) {
    const { session, abortSignal } = ctx;
    const auth = session.auth.current;
    const { PHACK_TOKEN: token, REDIS_URL: url } = process.env;
    const failure = { error: "Could not verify this link. Check the destination before retrying." };
    if (!token || !url || !auth || session.schedule || session.parent) return failure;
    const allowed = async () =>
      !abortSignal.aborted &&
      sessionCapability(session.auth, "organization.write") &&
      (await recheckCapability(auth, "organization.write"));
    if (!(await allowed())) return failure;
    const writer = createPhackLinkWriter(
      token,
      process.env.PHACK_URL ?? "https://phack.rs",
      getRedis({ url }),
    );
    for (let i = 0; i < RANDOM_SLUG_ATTEMPTS; i++) {
      const slug = input.slug ?? (await randomSlug(token, session.id + ":" + ctx.callId, i));
      const outcome = await writer.create(slug, input.destination, !input.slug, allowed);
      if (Result.isError(outcome)) return failure;
      const saved = outcome.value;
      if (saved.kind !== "exists" || input.slug)
        return { status: saved.kind, url: "https://phack.rs/" + saved.slug };
    }
    return { error: "Choose a different slug." };
  },
});
export default defineDynamic(({ session }) =>
  !session.parent &&
  !session.schedule &&
  process.env.PHACK_TOKEN &&
  process.env.REDIS_URL &&
  sessionCapability(session.auth, "organization.write")
    ? link
    : wireNull,
);
