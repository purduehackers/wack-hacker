import { Result } from "better-result";
import { z } from "zod";

import { RateLimited, Transient, UpstreamError } from "../../../../../../shared/core/errors.ts";
import { env } from "../../../env.ts";
import { notion } from "../../notion/lib/client.ts";

export { notion };

type HunterPath = "domain-search" | "email-finder" | "email-verifier";

/** Keep Hunter credentials and response bodies out of error messages. */
export async function hunter<S extends z.ZodType>(
  path: HunterPath,
  params: Record<string, string | undefined>,
  schema: S,
): Promise<Result<z.output<S>, UpstreamError | RateLimited | Transient>> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) query.set(key, value);
  }
  query.set("api_key", env.HUNTER_API_KEY ?? "");

  const operation = `Hunter ${path}`;
  const response = await Result.tryPromise({
    try: () => fetch(`https://api.hunter.io/v2/${path}?${query.toString()}`),
    catch: () => new Transient({ operation, detail: "request failed" }),
  });
  if (Result.isError(response)) return Result.err(response.error);

  const { status, ok } = response.value;
  if (status === 429)
    return Result.err(new RateLimited({ service: "Hunter", retryAfterMs: 1_000 }));
  if (status >= 500) return Result.err(new Transient({ operation, detail: `HTTP ${status}` }));
  if (!ok) {
    return Result.err(
      new UpstreamError({ service: "Hunter", status, detail: `${path} request failed` }),
    );
  }

  const body = await Result.tryPromise({
    try: () => response.value.json(),
    catch: () =>
      new UpstreamError({ service: "Hunter", status: 502, detail: `invalid ${path} JSON` }),
  });
  if (Result.isError(body)) return Result.err(body.error);
  const parsed = schema.safeParse(body.value);
  if (!parsed.success) {
    return Result.err(
      new UpstreamError({
        service: "Hunter",
        status: 502,
        detail: `invalid ${path} response: ${z.prettifyError(parsed.error)}`,
      }),
    );
  }
  return Result.ok(parsed.data);
}
