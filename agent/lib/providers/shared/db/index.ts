/** @fileoverview Reuse one libSQL HTTP client per process. Each package supplies its own environment. */

import type { Client } from "@libsql/client";
import { createClient } from "@libsql/client/web";
import { drizzle } from "drizzle-orm/libsql/web";

import * as schema from "./schemas/agent-artifacts.ts";
export { agentArtifacts, bufferSnapshots } from "./schemas/agent-artifacts.ts";

export type Db = ReturnType<typeof drizzle<typeof schema>>;

export type TursoConfig = Pick<Parameters<typeof createClient>[0], "authToken" | "url">;

/** Wraps a caller-supplied client, for example a local `file:` database. */
function buildDb(client: Client): Db {
  return drizzle(client, { schema });
}

let cached: Db | undefined;

/** The first call selects the database for the lifetime of this process. */
export function getDb(config: TursoConfig): Db {
  cached ??= buildDb(
    createClient(
      config.authToken === undefined
        ? { url: config.url }
        : { url: config.url, authToken: config.authToken },
    ),
  );
  return cached;
}
