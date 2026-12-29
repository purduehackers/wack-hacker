/** @fileoverview Notion and Sentry accept the bot's integration tokens through their official stdio servers. */
import { createRequire } from "node:module";

import type { ListToolsResult } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { Result } from "better-result";
import { z, json as jsonType } from "zod";

import { mcpFailure, withMcp } from "../../../shared/mcp.ts";
import type { Operation } from "./catalog.ts";
import { remote } from "./policy.ts";
import { providerOutput } from "./scope.ts";

const resolve = createRequire(import.meta.url).resolve;
type Domain = "notion" | "sentry";
function transport(domain: Domain) {
  const sentry = domain === "sentry";
  const path = resolve(
    sentry ? "@sentry/mcp-server/dist/sentry-mcp.cjs" : "@notionhq/notion-mcp-server/bin/cli.mjs",
  );
  const env: Record<string, string> = sentry
    ? { SENTRY_AUTH_TOKEN: process.env.SENTRY_API_TOKEN ?? "", SENTRY_NO_TELEMETRY: "1" }
    : { NOTION_TOKEN: process.env.NOTION_TOKEN ?? "" };
  return new StdioMCPTransport({ command: process.execPath, args: [path], env, stderr: "ignore" });
}

const json = z.record(z.string(), jsonType());
const text = z.array(z.object({ type: z.literal("text"), text: z.string() }));
function operation(
  domain: Domain,
  { name, inputSchema, description }: ListToolsResult["tools"][number],
): Operation[] {
  const key = domain + "__" + name;
  const access = remote.get(key)?.spec.access;
  const source = json.safeParse(inputSchema).data;
  if (!access || !source) return [];
  const schema = Result.try(() => z.fromJSONSchema(source));
  if (Result.isError(schema) || !(schema.value instanceof z.ZodObject)) return [];
  const fields = new Map(Object.entries(schema.value.shape));
  const scoped = domain === "sentry" && fields.has("organizationSlug");
  if (domain === "sentry") {
    for (const blocked of [
      "organizationSlug",
      "regionUrl",
      "url",
      "issueUrl",
      "replayUrl",
      "resourceUrl",
    ])
      fields.delete(blocked);
  }
  const input = z.strictObject(Object.fromEntries(fields));
  return [
    {
      key,
      domain,
      name,
      spec: {
        access,
        input,
        description: description ?? name,
        async execute(raw, { abortSignal: signal }) {
          const args = json.safeParse(input.safeParse(raw).data).data;
          if (!args) return Result.err(mcpFailure(domain));
          if (scoped) args.organizationSlug = process.env.SENTRY_ORG ?? "";
          return withMcp(
            domain,
            signal,
            async () => transport(domain),
            async (client) => {
              const result = await client.callTool({
                name,
                arguments: args,
                options: { signal, timeout: 20_000 },
              });
              if (result.isError) return Result.err(mcpFailure(domain));
              const body =
                text
                  .safeParse(result.content)
                  .data?.map((part) => part.text)
                  .join("\n") ?? "";
              const parsed = Result.try((): unknown => JSON.parse(body));
              return providerOutput(
                { domain, name },
                result.structuredContent ?? parsed.unwrapOr(body),
              );
            },
          );
        },
      },
    },
  ];
}

async function discover(domain: Domain) {
  const signal = AbortSignal.timeout(8000);
  const result = await withMcp(
    domain,
    signal,
    async () => transport(domain),
    async (client) => {
      const { tools } = await client.listTools({ options: { signal } });
      return Result.ok(tools.flatMap((tool) => operation(domain, tool)));
    },
  );
  return result.unwrapOr([]);
}

const schemas = new Map<Domain, Promise<Operation[]>>();
/** Share only tool definitions. Each operation starts a process with just its own credential. */
export async function packagedTools(domain: Domain) {
  if (
    domain === "notion"
      ? !process.env.NOTION_TOKEN
      : !process.env.SENTRY_API_TOKEN || !process.env.SENTRY_ORG
  )
    return [];
  const pending = schemas.get(domain) ?? discover(domain);
  schemas.set(domain, pending);
  const tools = await pending;
  if (!tools.length) schemas.delete(domain);
  return tools;
}
