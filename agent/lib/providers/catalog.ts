/** @fileoverview Production provider operations live in a single deferred Eve catalog. */

import { DISCORD_IDS } from "../../../shared/core/discord/constants.ts";
import { channelIds, includesChannel } from "../../../shared/discord-ids.ts";
import type { DomainToolRegistry, DomainToolSpec } from "./lib/policy/domain-tools.ts";
import { publishMedia } from "./media.ts";
import { BUFFER_TOOLS } from "./subagents/buffer/lib/registry.ts";
import { CLOUDFLARE_TOOLS } from "./subagents/cloudflare/lib/registry.ts";
import { CMS_TOOLS } from "./subagents/cms/lib/registry.ts";
import { COMMIT_OVERFLOW_TOOLS } from "./subagents/commit-overflow/lib/registry.ts";
import { DISCORD_TOOLS } from "./subagents/discord/lib/registry.ts";
import { FIGMA_TOOLS } from "./subagents/figma/lib/registry.ts";
import { FINANCE_TOOLS } from "./subagents/finance/lib/registry.ts";
import { GITHUB_TOOLS } from "./subagents/github/lib/registry.ts";
import { LINEAR_TOOLS } from "./subagents/linear/lib/registry.ts";
import { NOTION_TOOLS } from "./subagents/notion/lib/registry.ts";
import { OUTREACH_TOOLS } from "./subagents/outreach/lib/registry.ts";
import { SENTRY_TOOLS } from "./subagents/sentry/lib/registry.ts";
import { SHOPPING_TOOLS } from "./subagents/shopping/lib/registry.ts";
import { VERCEL_TOOLS } from "./subagents/vercel/lib/registry.ts";

const registry = {
  buffer: BUFFER_TOOLS,
  cloudflare: CLOUDFLARE_TOOLS,
  cms: CMS_TOOLS,
  "commit-overflow": COMMIT_OVERFLOW_TOOLS,
  discord: DISCORD_TOOLS,
  figma: FIGMA_TOOLS,
  finance: FINANCE_TOOLS,
  github: GITHUB_TOOLS,
  linear: LINEAR_TOOLS,
  notion: NOTION_TOOLS,
  outreach: OUTREACH_TOOLS,
  sentry: SENTRY_TOOLS,
  shopping: SHOPPING_TOOLS,
  vercel: VERCEL_TOOLS,
} satisfies Record<string, DomainToolRegistry>;

const credentials = new Map(
  Object.entries({
    cloudflare: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
    cms: ["PAYLOAD_CMS_API_KEY"],
    discord: ["DISCORD_BOT_TOKEN"],
    finance: ["HCB_ORG_SLUG"],
    figma: ["FIGMA_ACCESS_TOKEN", "FIGMA_TEAM_ID"],
    github: ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_INSTALLATION_ID", "GITHUB_ORG"],
    linear: ["LINEAR_API_KEY"],
    notion: ["NOTION_TOKEN"],
    sentry: ["SENTRY_API_TOKEN", "SENTRY_ORG"],
    vercel: ["VERCEL_API_TOKEN"],
  }),
);

export interface Operation {
  domain: string;
  name: string;
  key: string;
  spec: DomainToolSpec;
}

export const catalog = new Map<string, Operation>();
for (const [domain, tools] of Object.entries(registry)) {
  for (const [name, spec] of Object.entries(tools)) {
    // Eve reserves the MCP connection prefixes for its remote tools.
    const prefix = domain === "discord" || domain === "cms" ? domain + "_api" : domain;
    const key = prefix + "__" + name;
    catalog.set(key, { domain, name, key, spec });
  }
}

/** Public media is a root operation, separate from the provider registry inventory. */
export const operations = new Map(catalog);
operations.set("publish_media", {
  domain: "media",
  name: "publish_media",
  key: "publish_media",
  spec: publishMedia,
});

/** Provider secrets stay on the server. Missing credentials affect only dependent operations. */
export function configured(
  { domain, spec }: Operation,
  env: Record<string, string | undefined> = process.env,
) {
  if (domain === "commit-overflow" && spec.access.risk !== "read") {
    const rooms = env.COMMUNITY_CHANNEL_IDS ?? env.DISCORD_CHANNEL_IDS;
    if (
      !env.COMMIT_OVERFLOW_SECRET ||
      (rooms !== undefined &&
        !includesChannel(
          channelIds.safeParse(rooms).data ?? [],
          DISCORD_IDS.channels.COMMIT_OVERFLOW,
        ))
    )
      return false;
  }
  const required = spec.requires;
  const keys = required === undefined ? (credentials.get(domain) ?? []) : [required].flat();
  return keys.every(
    (name) =>
      !!env[name]?.trim() ||
      (name === "COMMIT_OVERFLOW_SECRET" && !!env.COMMIT_OVERFLOW_READER_SECRET?.trim()),
  );
}

/** Commit Overflow checks the project and post owner for each member operation. */
export function permission({ domain, spec }: Operation) {
  const read = spec.access.risk === "read";
  if (domain === "commit-overflow") return read ? "public.read" : "public.create";
  return read ? "organization.read" : "organization.write";
}
