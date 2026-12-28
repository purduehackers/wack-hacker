/** @fileoverview Create short links with stable slugs across Eve replays and bounded retries for collisions. */
import { UpstreamError } from "@repo/shared/errors";
import { wireNull } from "@repo/shared/json";
import {
  PHACK_RESERVED_SLUGS,
  PHACK_SLUG_PATTERN,
  type PhackWriteResult,
  writePhackLink,
} from "@repo/shared/phack";
import { Result } from "better-result";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { env } from "../env.ts";
import { authorizeCoreTool, coreToolFailure, isCoreToolVisible } from "../lib/policy/core-tools.ts";
import { guardToolExecution } from "../lib/serialization.ts";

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

type LinkOutcome =
  | { kind: Exclude<PhackWriteResult["kind"], "error">; slug: string }
  | { kind: "slug_unavailable" };

function linkOutput(result: LinkOutcome) {
  if (result.kind === "slug_unavailable") {
    return {
      ok: false,
      code: result.kind,
      message: "Could not find an unused random slug. Try again.",
    } as const;
  }

  const { kind, slug } = result;
  const url = `https://phack.rs/${slug}`;
  if (kind === "created" || kind === "same") {
    return { ok: true, created: kind === "created", url } as const;
  }
  if (kind === "exists") {
    return {
      ok: false,
      code: "slug_taken",
      message: `The slug ${slug} already points to a different destination.`,
    } as const;
  }
  const messages = {
    invalid_request: "The short-link API rejected this link. Check the slug and destination.",
    conflict: `The short-link API reported a conflict for ${slug}. Check the link before trying another slug.`,
    unverified: `Could not verify whether ${url} was created. Check the link before retrying.`,
  };
  return { ok: false, code: kind, message: messages[kind] } as const;
}

function linkFailure(status: number, detail: string) {
  return new UpstreamError({ service: "phack.rs API", status, detail });
}

/** Only try another generated slug after the server confirms a collision. */
export async function createPhackLink(
  input: z.output<typeof createPhackLinkInputSchema>,
  callKey: string,
  signal = AbortSignal.timeout(10_000),
): Promise<Result<LinkOutcome, UpstreamError>> {
  const token = env.PHACK_TOKEN;
  if (token === undefined) {
    return Result.err(linkFailure(503, "integration is not configured"));
  }
  for (let attempt = 0; attempt < RANDOM_SLUG_ATTEMPTS; attempt += 1) {
    const write = await Result.tryPromise({
      try: async () => {
        const slug = input.slug ?? (await randomSlug(token, callKey, attempt));
        const result = await writePhackLink({
          slug,
          destination: input.destination,
          token,
          signal,
          url: env.PHACK_URL,
        });
        return { result, slug };
      },
      catch: () => linkFailure(502, "link creation failed"),
    });
    if (Result.isError(write)) return write;
    const { result, slug } = write.value;
    if (result.kind === "error")
      return Result.err(linkFailure(result.status, "link creation failed"));
    if (result.kind !== "exists" || input.slug !== undefined) {
      return Result.ok({ kind: result.kind, slug });
    }
  }
  return Result.ok({ kind: "slug_unavailable" });
}

export default defineDynamic((ctx) => {
  if (!isCoreToolVisible("create_phack_link", ctx.session.auth.current)) return wireNull;
  return defineTool({
    description:
      "Create a phack.rs short link for an organizer. Use only when an organizer asks to create one. Provide an HTTPS destination; the optional slug defaults to a random 8-character path. Existing slugs are never overwritten.",
    inputSchema: createPhackLinkInputSchema,
    execute: async (input, toolCtx) =>
      guardToolExecution(async () => {
        const authorization = await authorizeCoreTool("create_phack_link", toolCtx);
        if (!authorization.allowed) return authorization.output;
        const signal = AbortSignal.any([toolCtx.abortSignal, AbortSignal.timeout(10_000)]);
        const result = await createPhackLink(
          input,
          `${toolCtx.session.id}:${toolCtx.callId}`,
          signal,
        );
        return Result.isError(result)
          ? coreToolFailure("phack.rs API", result.error)
          : linkOutput(result.value);
      }),
  });
});
