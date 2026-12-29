import { Result } from "better-result";
import { z } from "zod";

import { InvalidInput } from "../../../../../../../../shared/core/errors.ts";
import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { hunter, notion } from "../../client.ts";

const emailFinderResponseSchema = z.object({
  data: z
    .object({
      email: z.string().nullable().optional(),
      score: z.number().optional(),
      sources: z.array(z.object({ domain: z.string(), uri: z.string() })).optional(),
      verification: z.object({ status: z.string().optional() }).optional(),
    })
    .optional(),
});
const domainSearchResponseSchema = z.object({
  data: z
    .object({
      domain: z.string().optional(),
      organization: z.string().optional(),
      emails: z
        .array(
          z.object({
            value: z.string(),
            type: z.string().optional(),
            confidence: z.number().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

function extractDomain(urlOrDomain: string): string {
  const parsed = URL.parse(urlOrDomain.startsWith("http") ? urlOrDomain : `https://${urlOrDomain}`);
  return (parsed?.hostname ?? urlOrDomain).replace(/^www\./u, "");
}

async function leadDomain(
  domain: string | undefined,
  pageId: string | undefined,
): Promise<Result<string, InvalidInput>> {
  if (domain) return Result.ok(extractDomain(domain));
  if (pageId) {
    const page = await notion.pages.retrieve({ page_id: pageId });
    if ("properties" in page) {
      const { Website, Email } = page.properties;
      if (Website?.type === "url" && Website.url) return Result.ok(extractDomain(Website.url));
      if (Email?.type === "email" && Email.email) {
        const at = Email.email.indexOf("@");
        if (at !== -1 && at < Email.email.length - 1) return Result.ok(Email.email.slice(at + 1));
      }
    }
  }
  return Result.err(
    new InvalidInput({
      subject: "lead domain",
      issues: ["No domain provided and none derivable from page_id"],
    }),
  );
}

export const find_email_for_lead = defineTool({
  description: `Look up an email address via Hunter. If full_name is provided, uses /v2/email-finder with the domain. Otherwise uses /v2/domain-search. You may pass a Notion page_id to derive the domain from the Company's Website property.`,
  access: { risk: "read" },
  requires: "HUNTER_API_KEY",
  input: z.strictObject({
    domain: z.string().optional().describe("Company domain (e.g. example.com)"),
    page_id: z.string().optional().describe("Notion page id to read Website from"),
    full_name: z.string().optional().describe("Full name of target contact"),
    first_name: z.string().optional(),
    last_name: z.string().optional(),
  }),
  execute: async ({ domain, page_id, full_name, first_name, last_name }) => {
    const resolved = await leadDomain(domain, page_id);
    if (Result.isError(resolved)) return resolved;
    const resolvedDomain = resolved.value;

    if (full_name || (first_name && last_name)) {
      const result = await hunter(
        "email-finder",
        { domain: resolvedDomain, full_name, first_name, last_name },
        emailFinderResponseSchema,
      );
      return result.map(({ data }) => ({
        domain: resolvedDomain,
        email: data?.email ?? wireNull,
        score: data?.score ?? wireNull,
        verification: data?.verification?.status ?? wireNull,
      }));
    }

    const result = await hunter(
      "domain-search",
      { domain: resolvedDomain, limit: "10" },
      domainSearchResponseSchema,
    );
    return result.map(({ data }) => ({
      domain: resolvedDomain,
      organization: data?.organization ?? wireNull,
      emails: (data?.emails ?? []).map((entry) => ({
        value: entry.value,
        type: entry.type ?? wireNull,
        confidence: entry.confidence ?? wireNull,
      })),
    }));
  },
});
