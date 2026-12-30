/**
 * @fileoverview Publish the Hack Night version to the dashboard's Global Config.
 *
 * The dashboard reads `version` at request time. The bot uses the REST endpoint
 * directly because it only needs one idempotent upsert.
 */

import { parseConnectionString } from "@vercel/global-config";
import { messageOf, Transient, UpstreamError } from "@wack/io/errors.ts";
import { Result } from "better-result";
type HackNightError = Transient | UpstreamError;
export interface DashboardWriter {
  readonly setVersion: (
    version: string,
    confirm?: () => Promise<boolean>,
  ) => Promise<Result<undefined, HackNightError>>;
}

import { retryResult, upstreamRetry } from "@wack/events/retry.ts";

const VERCEL_API = "https://api.vercel.com";

export interface DashboardDeps {
  readonly vercelToken: string;
  readonly renew: () => Promise<boolean>;
  /** The dashboard's Global Config connection string, not the bot's own. */
  readonly connectionString: string;
}

/** Vercel accepts both legacy Edge Config and current Global Config connection strings. */
function globalConfigIdFrom(connectionString: string): Result<string, UpstreamError> {
  const connection = parseConnectionString(connectionString);
  if (!connection) {
    return Result.err(
      new UpstreamError({
        service: "vercel-global-config",
        status: 0,
        detail: "not a valid Global Config connection string",
      }),
    );
  }
  return Result.ok(connection.id);
}

function upsertError(cause: unknown): Transient | UpstreamError {
  if (Transient.is(cause) || UpstreamError.is(cause)) return cause;
  return new Transient({ operation: "global config upsert", detail: messageOf(cause) });
}

async function upsertVersion(
  url: string,
  token: string,
  version: string,
): Promise<Result<undefined, HackNightError>> {
  const sent = await Result.tryPromise({
    try: () =>
      fetch(url, {
        method: "PATCH",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ items: [{ operation: "upsert", key: "version", value: version }] }),
      }),
    catch: upsertError,
  });
  if (Result.isError(sent)) return sent;
  const response = sent.value;
  if (response.ok) return Result.ok(undefined);

  // A failed body read must preserve the HTTP status for the retry policy.
  const body = await Result.tryPromise({ try: () => response.text(), catch: upsertError });
  const detail = Result.isOk(body) ? body.value.slice(0, 200) : "";
  return Result.err(
    response.status < 500
      ? new UpstreamError({ service: "vercel-global-config", status: response.status, detail })
      : new Transient({ operation: "global config upsert", detail }),
  );
}

/** Validate configuration at startup so a bad connection string fails before Hack Night. */
export function createDashboardWriter(deps: DashboardDeps): Result<DashboardWriter, UpstreamError> {
  const globalConfigId = globalConfigIdFrom(deps.connectionString);
  if (Result.isError(globalConfigId)) return globalConfigId;

  const url = `${VERCEL_API}/v1/global-config/${globalConfigId.value}/items`;

  return Result.ok({
    setVersion: (version: string, confirm?: () => Promise<boolean>) =>
      retryResult(async () => {
        if (!(await deps.renew()) || (confirm && !(await confirm())))
          return Result.err(
            new UpstreamError({
              service: "vercel-global-config",
              status: 403,
              detail: "No current dashboard writer",
            }),
          );
        return upsertVersion(url, deps.vercelToken, version);
      }, upstreamRetry),
  });
}
