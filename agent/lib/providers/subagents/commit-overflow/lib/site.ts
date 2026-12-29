/**
 * @fileoverview Signed read requests to the Commit Overflow site.
 * The bot uses the same endpoint for snapshots. Limit these requests to the two read actions.
 */
import { createHmac } from "node:crypto";

import { Result } from "better-result";
import { z } from "zod";

import { profileSchema } from "../../../../../../shared/core/commit-overflow-card.ts";
import { Transient, UpstreamError } from "../../../../../../shared/core/errors.ts";
import { env } from "../../../env.ts";

export const SITE = "https://commit.purduehackers.com";

function signed(body: string, secret: string, time = Date.now()) {
  const stamp = String(time);
  return {
    "content-type": "application/json",
    "x-commit-time": stamp,
    "x-commit-signature": createHmac("sha256", secret)
      .update(stamp + "." + body)
      .digest("hex"),
  };
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);

export const communitySchema = z.object({
  season: z.string(),
  start: day,
  end: day,
  today: day,
  goal: z.int().positive(),
  badge: z.int().positive(),
  projects: z.int().min(0),
  builderDays: z.int().min(0),
  updates: z.int().min(0),
  badges: z.int().min(0),
  activity: z.array(z.object({ day, builders: z.int().min(0), updates: z.int().min(0) })),
  page: z.url(),
});
export type Community = z.output<typeof communitySchema>;

type ReadRequest = { action: "profile"; owner: string } | { action: "community" };

function siteError(status: number, detail: string) {
  return new UpstreamError({ service: "Commit Overflow", status, detail });
}

async function read<S extends z.ZodType>(
  payload: ReadRequest,
  schema: S,
  signal?: AbortSignal,
): Promise<Result<z.output<S>, Transient | UpstreamError>> {
  const secret = env.COMMIT_OVERFLOW_READER_SECRET || env.COMMIT_OVERFLOW_SECRET;
  if (!secret) return Result.err(siteError(503, "COMMIT_OVERFLOW_SECRET is not configured"));
  const body = JSON.stringify(payload);
  const operation = `Read Commit Overflow ${payload.action}`;
  const response = await Result.tryPromise({
    try: () =>
      fetch(`${SITE}/api/discord`, {
        method: "POST",
        body,
        headers: signed(body, secret),
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
      }),
    catch: () => new Transient({ operation, detail: "No response" }),
  });
  if (Result.isError(response)) return Result.err(response.error);
  const { status, ok } = response.value;
  if (status === 400) {
    return Result.err(siteError(status, "The Commit Overflow site does not support this read yet"));
  }
  if (status >= 500) return Result.err(new Transient({ operation, detail: `HTTP ${status}` }));
  if (!ok) return Result.err(siteError(status, "Request failed"));
  const data = await Result.tryPromise({
    try: () => response.value.json(),
    catch: () => siteError(502, "Invalid JSON response"),
  });
  if (Result.isError(data)) return Result.err(data.error);
  const parsed = schema.safeParse(data.value);
  if (!parsed.success) return Result.err(siteError(502, "Invalid response format"));
  return Result.ok(parsed.data);
}

/** A successful empty profile means the member has no project this season. */
export function readProfile(owner: string, signal?: AbortSignal) {
  return read({ action: "profile", owner }, profileSchema.nullable(), signal);
}

/** Fetch season totals and daily activity from the site. */
export function readCommunity(signal?: AbortSignal) {
  return read({ action: "community" }, communitySchema, signal);
}
