import { botAccess } from "@wack/discord/staging.ts";
import { z } from "zod";

import { policySettings } from "../lib/policy.ts";

/** An optional channel scope limits a deployment within the guild. */
export const settings = policySettings.safeExtend({
  DISCORD_BOT_TOKEN: z.string().min(1),
  ...botAccess.shape,
  EVE_SERVICE_URL: z.url().refine((value) => {
    const url = URL.parse(value);
    return (
      url?.protocol === "https:" || (url?.protocol === "http:" && url.hostname === "127.0.0.1")
    );
  }),
  AGENT_INGRESS_SECRET: z.string().min(32),
  REDIS_URL: z.url({ protocol: /^rediss?$/u }),
});
export type Settings = z.output<typeof settings>;
