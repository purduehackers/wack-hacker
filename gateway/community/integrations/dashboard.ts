/**
 * @fileoverview Publish the Hack Night version to the dashboard's Global Config.
 *
 * The dashboard reads `version` at request time. The bot uses the REST endpoint
 * directly because it only needs one idempotent upsert.
 */

import { parseConnectionString } from "@vercel/global-config";
import { Result } from "better-result";

import type { DashboardWriter, HackNightError } from "../commands/hack-night.ts";
import type { CommunityContext } from "../config.ts";
import { messageOf, Transient, UpstreamError } from "../core/errors.ts";
import { retryResult, upstreamRetry } from "../core/result/retry.ts";
import type { HackNightSettings } from "../hack.ts";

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

/** Rehearse the version change in the bot's own Redis namespace. Never touch the live dashboard. */
export function pilotDashboard(
  context: Pick<CommunityContext, "redis" | "config">,
  settings: Pick<HackNightSettings, "channelId" | "renew">,
): DashboardWriter {
  const key = "hack-night:pilot:" + context.config.DISCORD_BOT_CLIENT_ID + ":" + settings.channelId;
  return {
    pilot: true,
    async setVersion(version: string, confirm?: () => Promise<boolean>) {
      if (!(await settings.renew()) || (confirm && !(await confirm())))
        return Result.err(
          new UpstreamError({
            service: "pilot-dashboard",
            status: 403,
            detail: "No current writer",
          }),
        );
      const stored = await Result.tryPromise({
        try: () => context.redis.set(key, version),
        catch: upsertError,
      });
      if (Result.isError(stored)) return Result.err(stored.error);
      if (stored.value !== "OK")
        return Result.err(
          new Transient({ operation: "save pilot version", detail: "No acknowledgement" }),
        );
      return Result.ok(undefined);
    },
  };
}
