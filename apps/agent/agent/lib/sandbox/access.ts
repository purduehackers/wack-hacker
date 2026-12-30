import type { DynamicContext } from "eve/tools";

import { sessionCapability } from "../../../lib/access.ts";

/** Every virtual command uses the speaker and destination that own the session. */
export function canDiscoverDurableWorkspace(auth: DynamicContext["session"]["auth"]) {
  return sessionCapability(auth, "workspace.virtual");
}
