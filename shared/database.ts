/** @fileoverview A missing or unreachable Turso database must not block ordinary chat. */
import { type Client, createClient } from "@libsql/client/web";
import { Result } from "better-result";

import { workspaceConfig } from "../agent/lib/sandbox/access.ts";

let cached: { url: string; authToken: string; client: Client } | undefined;

async function bounded(input: Request | URL | string, init?: RequestInit) {
  const timeout = AbortSignal.timeout(5000);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const result = await Result.tryPromise(() =>
    fetch(input, { ...init, signal, redirect: "error" }),
  );
  return Result.isOk(result) ? result.value : Response.error();
}

function connect(config: NonNullable<ReturnType<typeof workspaceConfig>["data"]>) {
  if (cached?.url === config.url && cached.authToken === config.authToken && !cached.client.closed)
    return Result.ok(cached.client);
  const opened = Result.try(() => createClient({ ...config, fetch: bounded }));
  if (Result.isOk(opened)) cached = { ...config, client: opened.value };
  return opened;
}

/** Use the same database for workspaces, scoped memories and durable operation receipts. */
export function database(): Client | undefined {
  const config = workspaceConfig().data;
  const result = config && connect(config);
  let client: Client | undefined;
  if (result?.isOk()) client = result.value;
  return client;
}
