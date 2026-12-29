import type { DynamicContext } from "eve/tools";
import { z } from "zod";

import { sessionCapability } from "../../../shared/access.ts";

/** Every virtual command uses the speaker and destination that own the session. */
export function canDiscoverDurableWorkspace(auth: DynamicContext["session"]["auth"]) {
  return sessionCapability(auth, "workspace.virtual");
}

const storage = z.object({
  url: z.url().refine((value) => {
    const target = URL.parse(value);
    if (!target || !target.hostname || target.username || target.password) return false;
    const local =
      target.protocol === "http:" && target.hostname === "127.0.0.1" && !process.env.VERCEL;
    return local || target.protocol === "libsql:" || target.protocol === "https:";
  }),
  authToken: z.string().trim().min(1),
});

/** Discovery and execution must use the same storage settings. */
export function workspaceConfig() {
  return storage.safeParse({
    url: process.env.TURSO_DATABASE_URL,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });
}
