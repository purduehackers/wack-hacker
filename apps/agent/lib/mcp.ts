/** @fileoverview Each MCP request owns one client. Never retry an uncertain write. */

import { createMCPClient, type MCPClient, type MCPClientConfig } from "@ai-sdk/mcp";
import { UpstreamError } from "@wack/io/errors.ts";
import { httpStatusOf } from "@wack/io/failure-info.ts";
import { Result } from "better-result";

/** Never let credentials, raw HTTP errors or signed URLs leak through an SDK exception. */
export function mcpFailure(service: string) {
  return new UpstreamError({
    service,
    status: 502,
    detail: "The MCP server did not confirm this operation.",
  });
}

/** The same lifecycle covers tool discovery, authenticated reads and one approved dispatch. */
export async function withMcp<T>(
  service: string,
  signal: AbortSignal,
  transport: () => Promise<MCPClientConfig["transport"]>,
  run: (client: MCPClient) => Promise<Result<T, UpstreamError>>,
) {
  if (signal.aborted) return Result.err(mcpFailure(service));
  const result = await Result.tryPromise({
    try: async () => {
      const client = await createMCPClient({
        transport: await transport(),
        initializationOptions: { signal, timeout: 6000 },
        protocolVersionDiscovery: false,
        maxRetries: 0,
      });
      try {
        return await run(client);
      } finally {
        await client.close();
      }
    },
    catch: (cause) => {
      const status = httpStatusOf(cause);
      if (status) console.warn("MCP HTTP failure", service, status);
      return mcpFailure(service);
    },
  });
  return Result.flatten(result);
}
