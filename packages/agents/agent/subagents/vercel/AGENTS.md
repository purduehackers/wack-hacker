# Vercel tools

## Provider contracts

The domain runtime checks `VERCEL_API_TOKEN` before executing any tool.
Use `vercel()` from `lib/client.ts` and pass `TEAM` to team-scoped calls.

- Global Config uses `globalConfig` with methods such as `patchEdgeConfigItems`.
- Use the Sandbox session id for `sandbox_id` and a separate snapshot id for snapshots.
  Convert the timeout extension from seconds to milliseconds at the SDK boundary.
- Billing and sandbox command logs use JSON Lines endpoints outside the SDK.
  Keep their paths fixed and validate each row in `lib/streams.ts`.
- Promotion, rollback and rolling release requests return before the traffic
  change completes. Check deployment status before reporting completion.

## Credentials

The policy runtime filters audit input and output. For tools that return JSON
text, select safe fields before serialization. Use `serializeEnvMetadata` and
`serializeTokenMetadata` from `lib/redaction.ts` for environment variables and
Global Config tokens. SDK key creation can return multiple cleartext secrets.
Only expose public metadata such as the key hash and masked key.

## Adding a tool

Add one file per tool in `lib/tool_defs/<bundle>/`. Register it in
`lib/registry.ts` under `VERCEL_TOOLS` and add it to the matching skill or
the base tool set. Keep runtime instructions in `instructions.md` and
`lib/skill_defs/*.md`. Run `bun run --filter @repo/agents readmes` and
`bun run --filter @repo/agents check:capabilities`.
