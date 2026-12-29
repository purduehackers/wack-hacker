import { Result } from "better-result";
import { z } from "zod";

import { RateLimited, Transient, UpstreamError } from "../../../../../../shared/core/errors.ts";
import { env } from "../../../env.ts";

type FigmaError = RateLimited | Transient | UpstreamError;
const BASE_URL = "https://api.figma.com";
type Method = "GET" | "POST" | "PUT" | "DELETE";

/** Keep the original HTTP status if stream cleanup fails. Retrying a write could duplicate it. */
async function discardBody(response: Response) {
  const { body } = response;
  if (body) await Result.tryPromise(() => body.cancel());
}

async function send(
  method: Method,
  path: string,
  body?: unknown,
): Promise<Result<Response, FigmaError>> {
  const result = await Result.tryPromise({
    try: () => {
      const headers = new Headers({ "X-Figma-Token": env.FIGMA_ACCESS_TOKEN ?? "" });
      const init: RequestInit = { method, headers };
      if (body !== undefined) {
        headers.set("Content-Type", "application/json");
        init.body = JSON.stringify(body);
      }
      return fetch(BASE_URL + path, init);
    },
    catch: () => new Transient({ operation: `Figma ${method}`, detail: "Network request failed" }),
  });
  if (Result.isError(result)) return result;
  const response = result.value;
  if (response.ok) return result;
  await discardBody(response);
  const { status } = response;
  if (status === 429) return Result.err(new RateLimited({ service: "Figma", retryAfterMs: 1_000 }));
  if (status >= 500)
    return Result.err(new Transient({ operation: `Figma ${method}`, detail: `HTTP ${status}` }));
  return Result.err(
    new UpstreamError({ service: "Figma", status, detail: `${method} request failed` }),
  );
}

class FigmaClient {
  get teamId(): string {
    return env.FIGMA_TEAM_ID ?? "";
  }

  async request<S extends z.ZodType>(
    method: Method,
    path: string,
    schema: S,
    body?: unknown,
  ): Promise<Result<z.output<S>, FigmaError>> {
    const response = await send(method, path, body);
    if (Result.isError(response)) return Result.err(response.error);
    const invalidResponse = () =>
      new UpstreamError({
        service: "Figma",
        status: 502,
        detail: `Invalid ${method} response`,
      });
    const payload = await Result.tryPromise({
      try: () => response.value.json(),
      catch: invalidResponse,
    });
    if (Result.isError(payload)) return Result.err(payload.error);
    const parsed = z.safeParse(schema, payload.value);
    return parsed.success ? Result.ok(parsed.data) : Result.err(invalidResponse());
  }

  /** Check only the status for deletes and reactions that can return an empty body. */
  async confirm(
    method: "DELETE" | "POST",
    path: string,
    body?: unknown,
  ): Promise<Result<void, FigmaError>> {
    const response = await send(method, path, body);
    if (Result.isError(response)) return Result.err(response.error);
    await discardBody(response.value);
    return Result.ok(undefined);
  }
}

export const figma = new FigmaClient();
