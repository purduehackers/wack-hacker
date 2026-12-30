/** @fileoverview Create phack.rs links and verify uncertain writes against the original slug. */

import { createClient } from "@purduehackers/phack-cli";
import { messageOf, Transient } from "@wack/io/errors.ts";
import { Result } from "better-result";
import { z } from "zod";

export const PHACK_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}[A-Za-z0-9]$/u;
export const PHACK_RESERVED_SLUGS = new Set(["404", "api", "dashboard", "favicon", "login"]);

const storedLink = z.object({ d: z.string(), slug: z.string().optional() });
const createdLink = z.object({
  slug: z.string(),
  d: z.string(),
  status: z.enum(["created", "existing"]),
});

export type PhackWriteResult =
  | { readonly kind: "created" | "same" | "exists" }
  | {
      readonly kind: "invalid_request" | "conflict" | "unverified";
      readonly status?: number;
      readonly detail: string;
    }
  | { readonly kind: "error"; readonly status: number; readonly detail: string };

/** Keep the original failure if the verification read cannot confirm the destination. */
async function reconcileLink(
  slug: string,
  destination: string,
  client: ReturnType<typeof createClient>,
  failure: { readonly kind: "unverified"; readonly status?: number; readonly detail: string },
): Promise<PhackWriteResult> {
  // A timeout cancels the write signal, so give this read its own deadline.
  const read = await Result.tryPromise({
    try: () =>
      client
        .links({ slug })
        .get({ fetch: { signal: AbortSignal.timeout(3_000), redirect: "error" } }),
    catch: (cause) =>
      new Transient({ operation: "verify phack.rs link", detail: messageOf(cause) }),
  });
  if (Result.isError(read) || read.value.status !== 200) return failure;
  const parsed = storedLink.safeParse(read.value.data);
  if (
    !parsed.success ||
    (parsed.data.slug !== undefined && parsed.data.slug !== slug) ||
    parsed.data.d !== destination
  )
    return failure;
  return { kind: "same" };
}

/** Does not retry writes. A lost response triggers one read of the original slug. */
export async function writePhackLink(input: {
  readonly slug: string;
  readonly destination: string;
  readonly token: string;
  readonly signal: AbortSignal;
  readonly url?: string;
  readonly dispatch: boolean;
}): Promise<PhackWriteResult> {
  const { slug, destination, token, signal, url = "https://phack.rs" } = input;
  const target = URL.parse(destination);
  if (
    target?.protocol !== "https:" ||
    target.username ||
    target.password ||
    !PHACK_SLUG_PATTERN.test(slug) ||
    PHACK_RESERVED_SLUGS.has(slug.toLowerCase())
  )
    return { kind: "invalid_request", status: 400, detail: "Invalid slug or HTTPS destination" };
  const client = createClient(url, token);
  if (!input.dispatch)
    return reconcileLink(slug, destination, client, {
      kind: "unverified",
      detail: "Prior short-link attempt has no matching receipt",
    });
  const write = await Result.tryPromise({
    try: () => client.links.post({ slug, destination }, { fetch: { signal, redirect: "error" } }),
    catch: (cause) =>
      new Transient({ operation: "create phack.rs link", detail: messageOf(cause) }),
  });
  if (Result.isError(write)) {
    return reconcileLink(slug, destination, client, {
      kind: "unverified",
      detail: write.error.detail,
    });
  }

  const { status, data } = write.value;
  if (status === 200) {
    const parsed = createdLink.safeParse(data);
    if (parsed.success && parsed.data.slug === slug && parsed.data.d === destination) {
      return { kind: parsed.data.status === "created" ? "created" : "same" };
    }
  }
  // The API only returns 409 after confirming that this slug points elsewhere.
  if (status === 409) return { kind: "exists" };
  const detail = `Short-link API returned ${status}`;
  if (status === 400 || status === 422) return { kind: "invalid_request", status, detail };
  if ([401, 403, 404, 429].includes(status)) return { kind: "error", status, detail };
  return reconcileLink(slug, destination, client, { kind: "unverified", status, detail });
}
