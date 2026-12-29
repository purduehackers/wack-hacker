/** @fileoverview One authenticated MCP session per request. Never retry an uncertain change. */
import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { Result } from "better-result";
import { z, json as jsonType } from "zod";

import { UpstreamError } from "./core/errors.ts";

/** Keep transport errors and headers out of the agent history. */
export function unconfirmed() {
  return new UpstreamError({
    service: "Discord MCP",
    status: 502,
    detail: "Discord did not confirm this operation.",
  });
}

/** Bind authentication only when executing a call, and close the client before returning. */
export async function withDiscord<T>(
  signal: AbortSignal,
  run: (client: MCPClient) => Promise<Result<T, UpstreamError>>,
) {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!token || signal.aborted) return Result.err(unconfirmed());
  const result = await Result.tryPromise({
    try: async () => {
      const client = await createMCPClient({
        transport: {
          type: "http",
          url: "https://discord.purduehackers.com/mcp",
          headers: { "X-Discord-Token": token },
          redirect: "error",
        },
        initializationOptions: { signal, timeout: 5000 },
        protocolVersionDiscovery: false,
        maxRetries: 0,
      });
      try {
        return await run(client);
      } finally {
        await client.close();
      }
    },
    catch: unconfirmed,
  });
  return Result.flatten(result);
}

const receipt = z.object({
  isError: z.literal(false).optional(),
  structuredContent: z.record(z.string(), jsonType()),
});

/** Only a structured reply can confirm success. The MCP also returns user-facing text on errors. */
export async function discordCall(
  client: MCPClient,
  name: string,
  args: Record<string, z.JSONType>,
  signal: AbortSignal,
) {
  if (signal.aborted) return Result.err(unconfirmed());
  const output = await client.callTool({
    name,
    arguments: args,
    options: { signal, timeout: 15_000 },
  });
  const parsed = receipt.safeParse(output);
  return parsed.success ? Result.ok(parsed.data.structuredContent) : Result.err(unconfirmed());
}

/** Fixed workflows already know the exact tool, guild and approved destination. */
export function runDiscord(
  name: "list_events" | "edit_channel" | "assign_role",
  args: Record<string, z.JSONType>,
  signal: AbortSignal,
) {
  return withDiscord(signal, (client) => discordCall(client, name, args, signal));
}
