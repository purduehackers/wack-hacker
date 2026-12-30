/** @fileoverview Shared configuration checks for Discord context and Eve tool discovery. */

import { guildId } from "@wack/discord/members.ts";
import { z } from "zod";

import { discordId } from "./policy.ts";

export const credentials = new Map(
  Object.entries({
    cloudflare: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
    hunter: ["HUNTER_API_KEY"],
    resend: ["RESEND_API_KEY"],
    exa: ["EXA_API_KEY"],
    buffer: ["BUFFER_API_KEY", "BUFFER_ORGANIZATION_IDS"],
    cms: ["CMS_MCP_URL", "CMS_MCP_TOKEN"],
    figma: ["FIGMA_MCP_TOKEN"],
    discord: ["DISCORD_BOT_TOKEN"],
    github: ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_INSTALLATION_ID", "GITHUB_ORG"],
    linear: ["LINEAR_API_KEY"],
    notion: ["NOTION_TOKEN"],
    sentry: ["SENTRY_API_TOKEN", "SENTRY_ORG"],
    vercel: ["VERCEL_API_TOKEN"],
  }),
);

/** Archive research is opt-in even when a deployment already has its bearer. */
export function archiveToken() {
  return z
    .string()
    .trim()
    .regex(/^[!-~]{32,1024}$/u)
    .safeParse(process.env.ALEXANDRIA_ENABLED === "true" && process.env.ALEXANDRIA_MCP_TOKEN).data;
}

/** Reader credentials suffice for Commit Overflow lookups. Publishing also requires a publisher. */
export function hasCredentials(
  keys: readonly string[],
  env: Record<string, string | undefined> = process.env,
) {
  return keys.every(
    (name) =>
      !!env[name]?.trim() ||
      (name === "COMMIT_OVERFLOW_SECRET" && !!env.COMMIT_OVERFLOW_READER_SECRET?.trim()),
  );
}

const targetSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}[a-z0-9]$/u),
  audience: discordId,
});

/** Preserve the original disk tag across upgrades. The source channel is never an access check. */
export function projectComputer(authorized = true) {
  return targetSchema.safeParse({
    name: authorized && process.env.WACK_ORGANIZER_SANDBOX_NAME,
    audience: process.env.WACK_ORGANIZER_SANDBOX_CHANNEL_ID ?? guildId,
  }).data;
}
