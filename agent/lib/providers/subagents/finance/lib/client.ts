/** @fileoverview Read the public financial records for the configured organization. */
import { Result } from "better-result";
import { z } from "zod";

/** @fileoverview Read and validate public HCB v3 records in Transparency Mode. */
import {
  messageOf,
  RateLimited,
  Transient,
  UpstreamError,
} from "../../../../../../shared/core/errors.ts";
import { env } from "../../../env.ts";

const BASE_URL = "https://hcb.hackclub.com/api/v3";
const REQUEST_TIMEOUT_MS = 15_000;

type HcbFailure = RateLimited | Transient | UpstreamError;
type HcbQueryScalar = string | number | boolean;
type HcbQuery = Readonly<Record<string, HcbQueryScalar | HcbQueryScalar[] | null | undefined>>;

/** The finance runtime checks the organization slug before it calls a tool. */
export function hcbOrgSlug(): string {
  return env.HCB_ORG_SLUG ?? "";
}

function upstream(status: number, detail: string) {
  return new UpstreamError({ service: "HCB", status, detail });
}

async function httpFailure(response: Response, path: string) {
  const { status } = response;
  if (status === 404) {
    return upstream(status, `${path} — check the org slug or resource id.`);
  }
  if (status === 429) {
    const seconds = Number(response.headers.get("Retry-After"));
    return new RateLimited({
      service: "HCB",
      retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000,
    });
  }
  const body = await Result.tryPromise({
    try: () => response.text(),
    catch: (cause) => upstream(status, messageOf(cause)),
  });
  return Result.isError(body) ? body.error : upstream(status, body.value.slice(0, 200));
}

/** Fetch a public resource and reject invalid responses before projection. */
export async function hcbGet<S extends z.ZodType>(
  path: string,
  query: HcbQuery | undefined,
  schema: S,
): Promise<Result<z.output<S>, HcbFailure>> {
  const url = URL.parse(path.startsWith("http") ? path : `${BASE_URL}${path}`);
  if (!url) return Result.err(upstream(400, "Invalid HCB URL."));
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const v of value) url.searchParams.append(key, String(v));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  const response = await Result.tryPromise({
    try: () =>
      fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
    catch: (cause) => new Transient({ operation: "Fetch HCB records", detail: messageOf(cause) }),
  });
  if (Result.isError(response)) return Result.err(response.error);
  if (!response.value.ok) return Result.err(await httpFailure(response.value, url.pathname));
  const body = await Result.tryPromise({
    try: () => response.value.json(),
    catch: (cause) => upstream(502, `invalid JSON: ${messageOf(cause)}`),
  });
  if (Result.isError(body)) return Result.err(body.error);
  const parsed = schema.safeParse(body.value);
  if (!parsed.success) {
    return Result.err(upstream(502, `invalid response: ${z.prettifyError(parsed.error)}`));
  }
  return Result.ok(parsed.data);
}

/** Stop at a short page or the cap. Reject the whole scan if any page fails. */
export async function hcbPaginate<S extends z.ZodType>(
  path: string,
  query: HcbQuery,
  {
    maxItems = 500,
    maxPages = 10,
    perPage = 100,
  }: {
    maxItems?: number;
    maxPages?: number;
    perPage?: number;
  },
  schema: S,
): Promise<Result<z.output<S>[], HcbFailure>> {
  const results: z.output<S>[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await hcbGet(path, { ...query, page, per_page: perPage }, z.array(schema));
    if (Result.isError(batch)) return Result.err(batch.error);
    results.push(...batch.value);
    if (results.length >= maxItems) return Result.ok(results.slice(0, maxItems));
    if (batch.value.length < perPage) break;
  }
  return Result.ok(results);
}
