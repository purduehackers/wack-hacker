/** @fileoverview Static imports let Eve trace every provider. CI compares this list with every specialist registry. */
import bufferInstructions from "../../subagents/buffer/instructions.md" with { type: "text" };
import { BUFFER_SKILLS } from "../../subagents/buffer/lib/registry.ts";
import { BUFFER_RUNTIME } from "../../subagents/buffer/lib/runtime.ts";
import cloudflareInstructions from "../../subagents/cloudflare/instructions.md" with { type: "text" };
import { CLOUDFLARE_SKILLS } from "../../subagents/cloudflare/lib/registry.ts";
import { CLOUDFLARE_RUNTIME } from "../../subagents/cloudflare/lib/runtime.ts";
import cmsInstructions from "../../subagents/cms/instructions.md" with { type: "text" };
import { CMS_SKILLS } from "../../subagents/cms/lib/registry.ts";
import { CMS_RUNTIME } from "../../subagents/cms/lib/runtime.ts";
import commitOverflowInstructions from "../../subagents/commit-overflow/instructions.md" with { type: "text" };
import { COMMIT_OVERFLOW_SKILLS } from "../../subagents/commit-overflow/lib/registry.ts";
import { COMMIT_OVERFLOW_RUNTIME } from "../../subagents/commit-overflow/lib/runtime.ts";
import discordInstructions from "../../subagents/discord/instructions.md" with { type: "text" };
import { DISCORD_SKILLS } from "../../subagents/discord/lib/registry.ts";
import { DISCORD_RUNTIME } from "../../subagents/discord/lib/runtime.ts";
import figmaInstructions from "../../subagents/figma/instructions.md" with { type: "text" };
import { FIGMA_SKILLS } from "../../subagents/figma/lib/registry.ts";
import { FIGMA_RUNTIME } from "../../subagents/figma/lib/runtime.ts";
import financeInstructions from "../../subagents/finance/instructions.md" with { type: "text" };
import { FINANCE_SKILLS } from "../../subagents/finance/lib/registry.ts";
import { FINANCE_RUNTIME } from "../../subagents/finance/lib/runtime.ts";
import githubInstructions from "../../subagents/github/instructions.md" with { type: "text" };
import { GITHUB_SKILLS } from "../../subagents/github/lib/registry.ts";
import { GITHUB_RUNTIME } from "../../subagents/github/lib/runtime.ts";
import linearInstructions from "../../subagents/linear/instructions.md" with { type: "text" };
import { LINEAR_SKILLS } from "../../subagents/linear/lib/registry.ts";
import { LINEAR_RUNTIME } from "../../subagents/linear/lib/runtime.ts";
import notionInstructions from "../../subagents/notion/instructions.md" with { type: "text" };
import { NOTION_SKILLS } from "../../subagents/notion/lib/registry.ts";
import { NOTION_RUNTIME } from "../../subagents/notion/lib/runtime.ts";
import outreachInstructions from "../../subagents/outreach/instructions.md" with { type: "text" };
import { OUTREACH_SKILLS } from "../../subagents/outreach/lib/registry.ts";
import { OUTREACH_RUNTIME } from "../../subagents/outreach/lib/runtime.ts";
import sentryInstructions from "../../subagents/sentry/instructions.md" with { type: "text" };
import { SENTRY_SKILLS } from "../../subagents/sentry/lib/registry.ts";
import { SENTRY_RUNTIME } from "../../subagents/sentry/lib/runtime.ts";
import shoppingInstructions from "../../subagents/shopping/instructions.md" with { type: "text" };
import { SHOPPING_SKILLS } from "../../subagents/shopping/lib/registry.ts";
import { SHOPPING_RUNTIME } from "../../subagents/shopping/lib/runtime.ts";
import vercelInstructions from "../../subagents/vercel/instructions.md" with { type: "text" };
import { VERCEL_SKILLS } from "../../subagents/vercel/lib/registry.ts";
import { VERCEL_RUNTIME } from "../../subagents/vercel/lib/runtime.ts";
import { integrationDomain } from "./domain.ts";

export const INTEGRATION_DOMAINS = [
  integrationDomain(BUFFER_RUNTIME, BUFFER_SKILLS, bufferInstructions),
  integrationDomain(CLOUDFLARE_RUNTIME, CLOUDFLARE_SKILLS, cloudflareInstructions),
  integrationDomain(CMS_RUNTIME, CMS_SKILLS, cmsInstructions),
  integrationDomain(COMMIT_OVERFLOW_RUNTIME, COMMIT_OVERFLOW_SKILLS, commitOverflowInstructions),
  integrationDomain(DISCORD_RUNTIME, DISCORD_SKILLS, discordInstructions),
  integrationDomain(FIGMA_RUNTIME, FIGMA_SKILLS, figmaInstructions),
  integrationDomain(FINANCE_RUNTIME, FINANCE_SKILLS, financeInstructions),
  integrationDomain(GITHUB_RUNTIME, GITHUB_SKILLS, githubInstructions),
  integrationDomain(LINEAR_RUNTIME, LINEAR_SKILLS, linearInstructions),
  integrationDomain(NOTION_RUNTIME, NOTION_SKILLS, notionInstructions),
  integrationDomain(OUTREACH_RUNTIME, OUTREACH_SKILLS, outreachInstructions),
  integrationDomain(SENTRY_RUNTIME, SENTRY_SKILLS, sentryInstructions),
  integrationDomain(SHOPPING_RUNTIME, SHOPPING_SKILLS, shoppingInstructions),
  integrationDomain(VERCEL_RUNTIME, VERCEL_SKILLS, vercelInstructions),
] as const;
