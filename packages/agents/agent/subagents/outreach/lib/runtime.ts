import { UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";
import { z } from "zod";

import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import { OUTREACH_TOOLS } from "./registry.ts";

/** Only a lookup without a domain needs a Notion page to supply it. */
const notionDerivedLeadSchema = z.looseObject({
  page_id: z.string(),
  domain: z.literal("").optional(),
});

export const OUTREACH_RUNTIME = createDomainRuntime({
  domain: "outreach",
  label: "Outreach",
  service: "Outreach",
  tools: OUTREACH_TOOLS,
  credentials: {
    CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
    HUNTER_API_KEY: env.HUNTER_API_KEY,
    NOTION_TOKEN: env.NOTION_TOKEN,
  },
  configurationError: (name, input) => {
    const derivesDomainFromNotion =
      name === "find_email_for_lead" && notionDerivedLeadSchema.safeParse(input).success;
    return derivesDomainFromNotion && env.NOTION_TOKEN === undefined
      ? Result.err(
          new UpstreamError({
            service: "Outreach",
            status: 401,
            detail: "NOTION_TOKEN is not configured",
          }),
        )
      : Result.ok();
  },
});
