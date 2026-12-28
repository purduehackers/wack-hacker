import { createClient } from "@libsql/client/web";
import { defineSandboxProvider } from "eve/sandbox/provider";

import { tursoConfig } from "../../env.ts";
import { durableBashImplementation } from "./provider.ts";
import { WorkspaceStore } from "./store.ts";

let database: WorkspaceStore | undefined;

/** Share the HTTP client between the provider lifecycle and workflow steps. */
export function workspaceStore(): WorkspaceStore {
  database ??= new WorkspaceStore(createClient(tursoConfig()));
  return database;
}

export const DurableBashSandbox = defineSandboxProvider({
  name: "wack-durable-bash",
  stateProtocolVersion: 2,
  environment: () => durableBashImplementation(workspaceStore),
});
