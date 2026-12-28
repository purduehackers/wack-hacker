/** @fileoverview Reuse one libSQL HTTP client per process. Each package supplies its own environment. */

import type { Client } from "@libsql/client";
import { createClient } from "@libsql/client/web";
import { drizzle } from "drizzle-orm/libsql/web";

import * as actionAudit from "./schemas/action-audit.ts";
import * as agentArtifacts from "./schemas/agent-artifacts.ts";
import * as agentWorkspaces from "./schemas/agent-workspaces.ts";
import * as relations from "./schemas/relations.ts";
import * as scheduledTasks from "./schemas/scheduled-tasks.ts";
import * as shoppingCartItems from "./schemas/shopping-cart-items.ts";
import * as shoppingCarts from "./schemas/shopping-carts.ts";
import * as welcome from "./schemas/welcome.ts";

export * from "./enums.ts";
export { actionAudit } from "./schemas/action-audit.ts";
export { agentArtifacts, bufferOperations, bufferSnapshots } from "./schemas/agent-artifacts.ts";
export { agentWorkspaceOperations, agentWorkspaces } from "./schemas/agent-workspaces.ts";
export { scheduledTasks } from "./schemas/scheduled-tasks.ts";
export { shoppingCartItems } from "./schemas/shopping-cart-items.ts";
export { shoppingCarts } from "./schemas/shopping-carts.ts";
export { welcomeMilestones, welcomeTurns } from "./schemas/welcome.ts";

const schema = {
  ...agentArtifacts,
  ...agentWorkspaces,
  ...shoppingCarts,
  ...shoppingCartItems,
  ...scheduledTasks,
  ...actionAudit,
  ...relations,
  ...welcome,
};

export type Db = ReturnType<typeof drizzle<typeof schema>>;

export type TursoConfig = Pick<Parameters<typeof createClient>[0], "authToken" | "url">;

/** Wraps a caller-supplied client, for example a local `file:` database. */
export function buildDb(client: Client): Db {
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
