/** @fileoverview One authenticated MCP session per request. Never retry an uncertain change. */

import type { MCPClient } from "@ai-sdk/mcp";
import type { UpstreamError } from "@wack/io/errors.ts";
import { Result } from "better-result";
import { z, json as jsonType } from "zod";

import { mcpFailure, withMcp } from "./mcp.ts";

/** Keep transport errors and headers out of the agent history. */
export function unconfirmed() {
  return mcpFailure("Discord MCP");
}

/** Bind authentication only when executing a call, and close the client before returning. */
export async function withDiscord<T>(
  signal: AbortSignal,
  run: (client: MCPClient) => Promise<Result<T, UpstreamError>>,
) {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!token || signal.aborted) return Result.err(unconfirmed());
  return withMcp(
    "Discord MCP",
    signal,
    async () => ({
      type: "http",
      url: "https://discord.purduehackers.com/mcp",
      headers: { "X-Discord-Token": token },
      redirect: "error",
    }),
    run,
  );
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
  name: "list_events" | "edit_channel" | "assign_role" | "remove_role",
  args: Record<string, z.JSONType>,
  signal: AbortSignal,
) {
  return withDiscord(signal, (client) => discordCall(client, name, args, signal));
}
