# Cloudflare tools

## Upstream

Use the Cloudflare SDK in `lib/client.ts`. The domain runtime checks
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` before tool execution.
Outreach also checks both credentials before using the shared email client.

DNS records, Email Routing rules and sending subdomains use zone IDs.
Destination addresses and transactional email sends use the account ID.

## Provider contracts

- Use `emailRouting.rules.list({ zone_id })` to iterate through all rule pages.
  Forwarding requires exactly one verified destination, including catch-all rules.
- Use `emailRouting.dns.create` to enable routing and `emailRouting.dns.delete` to
  disable it. Both change MX records and require second-party confirmation.
- DNS tools accept the six record types with a plain string value.
  MX requires priority. Use a TTL of 1 for automatic selection.
- `emailSending.send` can report permanent bounces in a successful HTTP response.
  Check `permanent_bounces` before recording delivery.

## Adding a tool

Put the tool in `lib/tool_defs/<bundle>/<tool>.ts`. Add it to `CLOUDFLARE_TOOLS`
and the corresponding skill's `tools` array in `lib/registry.ts`. Keep guidance
for the agent in `instructions.md` or `lib/skill_defs/<bundle>.md`.

Run `bun run --filter @repo/agents readmes` to update the generated tool tables.
CI checks that every tool belongs to the base set or a skill.
