import { z } from "zod";

import { features } from "./features.ts";

const channels = z
  .string()
  .transform((value) =>
    value
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.string().regex(/^[1-9]\d{16,19}$/u)));

/** Explicit pilot channels keep the daemon silent everywhere else. */
export const settings = z.object({
  WACK_CONVERSATION: features.optional(),
  WACK_SHOW_LATENCY: z.enum(["0", "1"]).optional(),
  DISCORD_BOT_TOKEN: z.string().min(1),
  DISCORD_BOT_CLIENT_ID: z.string().regex(/^[1-9]\d{16,19}$/u),
  DISCORD_CHANNEL_IDS: channels.refine((ids) => ids.length > 0),
  ORGANIZER_CHANNEL_IDS: channels.default([]),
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
