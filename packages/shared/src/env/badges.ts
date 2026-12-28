/** @fileoverview The supervisor and the gateway must agree on when the badge service is available. */
import { z } from "zod";

import { discordSnowflake } from "../formats.ts";

const serviceOrigin = z.url({ protocol: /^https$/u }).refine((value) => {
  const url = URL.parse(value);
  return url !== null && (value === url.origin || value === url.origin + "/");
}, "Use the HTTPS origin of the badge service without a path or credentials");

/** Only an operator can configure where the bot sends the badge service credential. */
export const badgeEnvironment = {
  BADGES_URL: serviceOrigin.optional(),
  BADGES_API_SECRET: z.string().min(32).regex(/^\S+$/u).optional(),
  BADGES_CHANNEL_ID: discordSnowflake.default("1418162647005790342"),
};

interface BadgeSettings {
  BADGES_URL?: string | undefined;
  BADGES_API_SECRET?: string | undefined;
  AGENT_INGRESS_SECRET: string;
  BOT_INGRESS_SECRET: string;
}

/** Reject partial configuration and credentials shared with either direction of the bot bridge. */
export function validateBadgeEnvironment(settings: BadgeSettings, ctx: z.RefinementCtx) {
  const secret = settings.BADGES_API_SECRET;
  if (secret === undefined && settings.BADGES_URL === undefined) return;
  if (settings.BADGES_URL === undefined) {
    ctx.addIssue({ code: "custom", path: ["BADGES_URL"], message: "Badge service URL required" });
  }
  if (
    secret === undefined ||
    secret === settings.AGENT_INGRESS_SECRET ||
    secret === settings.BOT_INGRESS_SECRET
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["BADGES_API_SECRET"],
      message: "Use a dedicated badge service secret",
    });
  }
}
