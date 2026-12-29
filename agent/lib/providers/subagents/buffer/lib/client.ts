/**
 * @fileoverview Check Buffer account scope before each operation and share quota across instances.
 * Journal mutations so a lost response never causes an automatic second write.
 */
import { createHash, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";

import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { json, z } from "zod";

import type { KnownError } from "../../../../../../shared/core/errors.ts";
import {
  InvalidInput,
  RateLimited,
  Transient,
  UpstreamError,
} from "../../../../../../shared/core/errors.ts";
import { jsonCodec, wireNull } from "../../../../../../shared/core/json.ts";
import { env, tursoConfig } from "../../../env.ts";
import { redactProviderText } from "../../../lib/policy/provider-redaction.ts";
import { bufferOperations, getDb } from "../../../shared/db/index.ts";
import { getRedis } from "../../../shared/redis/client.ts";
import { executeOnce } from "./replay.ts";
import { assertOrganizationScope, mutationErrors } from "./results.ts";
import type { BufferResult } from "./results.ts";
import { operationDocument } from "./schema.ts";
export { bufferResultSchema, mutationErrors } from "./results.ts";
export type { BufferResult } from "./results.ts";

const responseSchema = jsonCodec(
  z.object({
    data: z.record(z.string(), json()).nullish(),
    errors: z.array(z.object({ message: z.string(), extensions: json().optional() })).optional(),
  }),
);
const scopeSchema = z.object({
  account: z.object({ organizations: z.array(z.object({ id: z.string() })) }),
});
const MAX_RESPONSE_BYTES = 8_000_000;
type BufferResponse = z.output<typeof responseSchema> & { rateLimit: string | undefined };
type Variables = Readonly<Record<string, z.JSONType>>;

/** A missing allowlist must block both interactive calls and scheduled snapshots. */
export function allowedOrganizations(): Result<string[], InvalidInput> {
  const ids =
    env.BUFFER_ORGANIZATION_IDS?.split(",")
      .map((id) => id.trim())
      .filter(Boolean) ?? [];
  if (ids.length === 0)
    return Result.err(
      new InvalidInput({
        subject: "BUFFER_ORGANIZATION_IDS",
        issues: ["Configure at least one Buffer organization"],
      }),
    );
  return Result.ok(ids);
}

function retrySeconds(response: Response, rateLimit: string | undefined) {
  const exhausted = [...(rateLimit ?? "").matchAll(/r\s*=\s*0\s*;\s*t\s*=\s*(\d+)/gu)].map(
    (match) => Number(match[1]),
  );
  const retry = Number(response.headers.get("retry-after"));
  return Math.max(0, ...exhausted, response.status === 429 ? retry || 60 : 0);
}

/** Limit the stream itself because a missing or compressed Content-Length can hide oversized payloads. */
async function readResponse(
  response: Response,
  rateLimit: string | undefined,
): Promise<Result<BufferResponse, UpstreamError>> {
  const failure = (detail: string) =>
    new UpstreamError({ service: "Buffer", status: response.status, detail });
  if (!response.ok) return Result.err(failure("Buffer HTTP request failed"));
  const reader = response.body?.getReader();
  if (reader === undefined) return Result.err(failure("Buffer returned no body"));
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.length;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return Result.err(
        failure("Buffer response exceeds 8 MB. Narrow the selection or page size."),
      );
    }
    chunks.push(part.value);
  }
  const parsed = responseSchema.safeParse(await new Blob(chunks).text());
  if (!parsed.success) return Result.err(failure("Invalid Buffer response"));
  return Result.ok({ ...parsed.data, rateLimit });
}

/** Serialize calls across instances because every request consumes the same API key's quota. */
async function request(
  query: string,
  variables: Variables,
  signal: AbortSignal,
): Promise<Result<BufferResponse, KnownError>> {
  const apiKey = env.BUFFER_API_KEY;
  if (apiKey === undefined)
    return Result.err(
      new InvalidInput({
        subject: "BUFFER_API_KEY",
        issues: ["Configure a Buffer API key"],
      }),
    );
  const body = JSON.stringify({ query, variables });
  if (Buffer.byteLength(body) > 500_000)
    return Result.err(
      new InvalidInput({ subject: "Buffer request", issues: ["Request exceeds 500 KB"] }),
    );
  const key = `buffer:rate:${createHash("sha256").update(apiKey).digest("hex").slice(0, 16)}`;
  const token = randomUUID();
  const outcome = await Result.tryPromise({
    try: async (): Promise<Result<BufferResponse, KnownError>> => {
      const redis = getRedis({ url: env.REDIS_URL });
      const deadline = Date.now() + 25_000;
      while ((await redis.set(`${key}:lock`, token, { nx: true, px: 30_000 })) !== "OK") {
        if (Date.now() >= deadline)
          return Result.err(
            new Transient({
              operation: "Buffer",
              detail: "Retry after the current request completes",
            }),
          );
        await setTimeout(250, undefined, { signal });
      }
      try {
        const remaining = await redis.pttl(`${key}:blocked`);
        if (remaining !== -2)
          return Result.err(
            new RateLimited({
              service: "Buffer",
              retryAfterMs: remaining > 0 ? remaining : 60_000,
            }),
          );
        const response = await fetch("https://api.buffer.com", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        });
        const rateLimit = response.headers.get("ratelimit") ?? undefined;
        const wait = retrySeconds(response, rateLimit);
        if (wait > 0) await redis.set(`${key}:blocked`, "1", { ex: Math.ceil(wait) });
        if (response.status === 429)
          return Result.err(new RateLimited({ service: "Buffer", retryAfterMs: wait * 1000 }));
        return await readResponse(response, rateLimit);
      } finally {
        await redis.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          [`${key}:lock`],
          [token],
        );
      }
    },
    catch: () => new Transient({ operation: "Buffer", detail: "Request or quota check failed" }),
  });
  return Result.flatten(outcome);
}

/** Even ID-only operations require a key with access only to configured organizations. */
async function assertAccountScope(signal: AbortSignal): Promise<Result<void, KnownError>> {
  const allowed = allowedOrganizations();
  if (Result.isError(allowed)) return Result.err(allowed.error);
  const result = await request("query { account { organizations { id } } }", {}, signal);
  if (Result.isError(result)) return Result.err(result.error);
  const scope = scopeSchema.safeParse(result.value.data);
  if (!scope.success || result.value.errors?.length)
    return Result.err(
      new UpstreamError({
        service: "Buffer",
        status: 200,
        detail: "Could not verify account memberships",
      }),
    );
  return assertOrganizationScope(
    scope.data.account.organizations.map((membership) => membership.id),
    allowed.value,
  );
}

async function executeRequest(
  name: string,
  variables: Variables,
  document: string,
  signal: AbortSignal,
): Promise<Result<BufferResult, KnownError>> {
  const response = await request(document, variables, signal);
  if (Result.isError(response)) return Result.err(response.error);
  const data = response.value.data?.[name];
  const errors = [
    ...(response.value.errors ?? []).map((issue) => issue.message),
    ...(data === undefined ? ["Buffer returned no operation result"] : mutationErrors(data)),
  ].map(redactProviderText);
  const result: BufferResult = {
    ok: errors.length === 0,
    operation: name,
    data: data ?? wireNull,
    errors,
  };
  if (response.value.rateLimit !== undefined) result.rateLimit = response.value.rateLimit;
  return Result.ok(result);
}

/** Check the account boundary for every call, including mutations with ID-only inputs. */
export async function executeBuffer(
  name: string,
  variables: Variables,
  selection: string | undefined,
  callKey: string,
  signal: AbortSignal,
): Promise<Result<BufferResult, KnownError>> {
  const operation = operationDocument(name, variables, selection);
  if (Result.isError(operation)) return Result.err(operation.error);
  const { kind, document } = operation.value;
  const scope = await assertAccountScope(signal);
  if (Result.isError(scope)) return Result.err(scope.error);
  const run = () => executeRequest(name, variables, document, signal);
  if (kind === "query") return run();
  const db = () => getDb(tursoConfig());
  const inputHash = createHash("sha256")
    .update(JSON.stringify([document, variables]))
    .digest("hex");
  return executeOnce(
    inputHash,
    {
      start: async () =>
        (
          await db()
            .insert(bufferOperations)
            .values({
              id: callKey,
              operation: name,
              inputHash,
              status: "started",
              createdAt: new Date().toISOString(),
            })
            .onConflictDoNothing()
            .returning()
        ).length > 0,
      previous: async () =>
        (await db().select().from(bufferOperations).where(eq(bufferOperations.id, callKey)))[0],
      finish: async (result) => {
        await db()
          .update(bufferOperations)
          .set({ status: "completed", result: JSON.stringify(result) })
          .where(eq(bufferOperations.id, callKey));
      },
    },
    run,
  );
}
