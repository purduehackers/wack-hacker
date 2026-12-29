import { z } from "zod";

export const zoneId = z
  .string()
  .min(1)
  .describe("Cloudflare zone id — resolve a domain name to one with list_zones");

/** Only these DNS record types round-trip as a plain content string. */
export const recordType = z
  .literal(["A", "AAAA", "CNAME", "MX", "NS", "TXT"])
  .describe("DNS record type");

export const ruleId = z.string().min(1).describe("Email Routing rule id");

export const routingRuleInput = z.strictObject({
  zone_id: zoneId,
  match_address: z.email().describe("The address on this domain to match, e.g. hello@example.com"),
  forward_to: z.array(z.email()).length(1).describe("One verified destination address"),
  name: z.string().exactOptional(),
  enabled: z.boolean().default(true),
  priority: z.int().min(0).max(2_147_483_647).exactOptional(),
});

export const recordInput = z
  .strictObject({
    zone_id: zoneId,
    name: z.string().min(1).describe("Record name, e.g. `mail.example.com` or `@` for the apex"),
    type: recordType,
    content: z.string().min(1).describe("Record value"),
    ttl: z
      .union([z.literal(1), z.int().min(60).max(86_400)])
      .default(3600)
      .describe("Seconds or 1 for automatic"),
    comment: z.string().exactOptional().describe("Free-text note stored alongside the record"),
    proxied: z
      .boolean()
      .exactOptional()
      .describe("Route through Cloudflare's proxy (A/AAAA/CNAME only)"),
    priority: z
      .int()
      .min(0)
      .max(65_535)
      .exactOptional()
      .describe("Required for MX, ignored otherwise"),
  })
  .refine(({ type, priority }) => type !== "MX" || priority !== undefined, {
    path: ["priority"],
    message: "MX records require a priority",
  });
