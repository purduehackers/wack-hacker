/** @fileoverview Shared configuration checks for Discord context and Eve tool discovery. */

import { z } from "zod";

import { channelPolicy, discordId } from "./policy.ts";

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

/** The MCP server requires its dedicated archive bearer. */
export function archiveToken() {
  return z
    .string()
    .trim()
    .regex(/^[!-~]{32,1024}$/u)
    .safeParse(process.env.ALEXANDRIA_MCP_TOKEN).data;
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

/** Only the configured organizer room can host the shared computer. */
export function projectComputer(channel: unknown) {
  const audience = process.env.WACK_ORGANIZER_SANDBOX_CHANNEL_ID;
  const matches =
    audience && audience === channel && channelPolicy(audience).environment === "organizer";
  return targetSchema.safeParse({
    name: process.env.WACK_ORGANIZER_SANDBOX_NAME,
    audience: matches && audience,
  }).data;
}
