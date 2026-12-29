import { z } from "zod";

import { discordId, policySettings } from "../shared/policy.ts";
import { features } from "./features.ts";

/** An optional channel scope limits a deployment within the guild. */
export const settings = policySettings.safeExtend({
  WACK_CONVERSATION: features.optional(),
  WACK_MEMORY_REVIEW: z.literal(["0", "1"]).optional(),
  DISCORD_BOT_TOKEN: z.string().min(1),
  DISCORD_BOT_CLIENT_ID: discordId,
  AGENT_URL: z.url().refine((value) => {
    const url = URL.parse(value);
    return (
      url?.protocol === "https:" || (url?.protocol === "http:" && url.hostname === "127.0.0.1")
    );
  }),
  AGENT_INGRESS_SECRET: z.string().min(32),
  REDIS_URL: z.url({ protocol: /^rediss?$/u }),
});
export type Settings = z.output<typeof settings>;
