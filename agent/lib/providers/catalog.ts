/** @fileoverview Production provider operations live in a single deferred Eve catalog. */

import { DISCORD_IDS } from "../../../shared/core/discord/constants.ts";
import { channelIds, includesChannel } from "../../../shared/discord-ids.ts";
import * as buffer from "./buffer/index.ts";
import * as cms from "./cms/index.ts";
import * as commitOverflow from "./commit-overflow/index.ts";
import * as figma from "./figma/index.ts";
import * as github from "./github/index.ts";
import { positionRole } from "./lib/discord/roles.ts";
import type { DomainToolRegistry, DomainToolSpec } from "./lib/policy/domain-tools.ts";
import * as linear from "./linear/index.ts";
import { publishMedia } from "./media.ts";
import * as notion from "./notion/index.ts";
import { link } from "./phack.ts";
import * as sentry from "./sentry/index.ts";
import * as vercel from "./vercel/index.ts";
const registry = {
  discord: { position_role: positionRole },
  buffer,
  cms,
  "commit-overflow": commitOverflow,
  figma,
  github,
  linear,
  notion,
  sentry,
  vercel,
} satisfies Record<string, DomainToolRegistry>;

const credentials = new Map(
  Object.entries({
    cloudflare: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
    hunter: ["HUNTER_API_KEY"],
    resend: ["RESEND_API_KEY"],
    exa: ["EXA_API_KEY"],
    buffer: ["BUFFER_API_KEY", "BUFFER_ORGANIZATION_IDS"],
    cms: ["PAYLOAD_CMS_API_KEY"],
    discord: ["DISCORD_BOT_TOKEN"],
    figma: ["FIGMA_ACCESS_TOKEN", "FIGMA_TEAM_ID"],
    github: ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_INSTALLATION_ID", "GITHUB_ORG"],
    linear: ["LINEAR_API_KEY"],
    notion: ["NOTION_TOKEN"],
    sentry: ["SENTRY_API_TOKEN", "SENTRY_ORG"],
    vercel: ["VERCEL_API_TOKEN"],
  }),
);

export interface OperationInfo {
  domain: string;
  name: string;
  key: string;
  spec: Pick<DomainToolSpec, "access" | "requires" | "input">;
}
export interface Operation extends OperationInfo {
  spec: DomainToolSpec;
}

export const catalog = new Map<string, Operation>();
for (const [domain, tools] of Object.entries(registry)) {
  for (const [name, spec] of Object.entries(tools)) {
    // Eve reserves the MCP connection prefixes for its remote tools.
    const key = domain + "_" + name;
    catalog.set(key, { domain, name, key, spec });
  }
}

/** Public media is a root operation, separate from the provider registry inventory. */
export const operations = new Map(catalog);
operations.set("create_phack_link", {
  key: "create_phack_link",
  domain: "phack",
  name: "create_phack_link",
  spec: link,
});
operations.set("publish_media", {
  domain: "media",
  name: "publish_media",
  key: "publish_media",
  spec: publishMedia,
});

/** Provider secrets stay on the server. Missing credentials affect only dependent operations. */
export function configured(
  { domain, name, spec }: OperationInfo,
  env: Record<string, string | undefined> = process.env,
) {
  if (domain === "figma" && name === "list_comments" && env.FIGMA_MCP_TOKEN?.trim()) return false;
  if (domain === "commit-overflow" && spec.access.risk !== "read") {
    const rooms = env.DISCORD_CHANNEL_IDS;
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
export function permission({ domain, spec }: OperationInfo) {
  const read = spec.access.risk === "read";
  if (domain === "commit-overflow") return read ? "public.read" : "public.create";
  return read ? "organization.read" : "organization.write";
}
