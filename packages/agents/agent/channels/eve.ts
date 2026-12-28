/** Eve checks route credentials before local and preview invocations can assume a Discord identity. */

import { panic, Result } from "better-result";
import { localDev, vercelOidc } from "eve/channels/auth";
import { defaultEveAuth, eveChannel } from "eve/channels/eve";

import { impersonatedAuth } from "../lib/discord/impersonate.ts";

export default eveChannel({
  auth: [vercelOidc(), localDev()],
  async onMessage(ctx) {
    const impersonated = await impersonatedAuth();
    // Eve dispatches even anonymous turns, so a failed lookup must stop the hook.
    if (Result.isError(impersonated)) {
      return panic(impersonated.error.message, impersonated.error);
    }
    return { auth: impersonated.value ?? defaultEveAuth(ctx) };
  },
});
