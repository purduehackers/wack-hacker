import { createClient } from "@libsql/client/web";
import { panic } from "better-result";
import { defineSandboxProvider } from "eve/sandbox/provider";

import { workspaceConfig } from "../../../lib/database.ts";
import { durableBashImplementation } from "./provider.ts";
import { WorkspaceStore } from "./store.ts";

let database: WorkspaceStore | undefined;

/** Share the HTTP client between the provider lifecycle and workflow steps. */
export function workspaceStore(): WorkspaceStore {
  const config = workspaceConfig();
  if (!config.success) return panic("Workspace storage is unavailable");
  database ??= new WorkspaceStore(createClient(config.data));
  return database;
}

export const DurableBashSandbox = defineSandboxProvider({
  name: "wack-durable-bash",
  stateProtocolVersion: 2,
  environment: () => durableBashImplementation(workspaceStore, () => workspaceConfig().success),
});
