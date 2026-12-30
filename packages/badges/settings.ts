/** @fileoverview Eve and the bot's recovery schedule must use the same workshop. */

import { discordSnowflake } from "@wack/discord/formats.ts";
import { z } from "zod";

const serviceOrigin = z.url({ protocol: /^https$/u }).refine((value) => {
  const url = URL.parse(value);
  return url !== null && (value === url.origin || value === url.origin + "/");
}, "Use the HTTPS origin of the badge service without a path or credentials");

/** Only an operator can configure where the bot sends the badge service credential. */
export const workshopSettings = z.object({
  BADGES_URL: serviceOrigin,
  BADGES_API_SECRET: z.string().min(32).regex(/^\S+$/u),
  BADGES_CHANNEL_ID: discordSnowflake.default("1418162647005790342"),
});
