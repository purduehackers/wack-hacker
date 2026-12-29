/** @fileoverview Buffer owns the post API. Wack stores daily observations from its read-only MCP tools. */
import { Result } from "better-result";
import { z } from "zod";

import { InvalidInput, type KnownError } from "../../../../shared/core/errors.ts";
import { stored } from "../../../../shared/core/json.ts";
import { mcpFailure, withMcp } from "../../../../shared/mcp.ts";

export const bufferUrl = "https://mcp.buffer.com/mcp";

/** All Buffer callers share the deployment’s explicit organization list. */
export function allowedOrganizations() {
  const ids = process.env.BUFFER_ORGANIZATION_IDS?.split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return ids?.length
    ? Result.ok(ids)
    : Result.err(
        new InvalidInput({ subject: "Buffer account", issues: ["Missing organization scope"] }),
      );
}

const account = z.object({
  organizations: z.array(z.object({ organizationId: z.string() })).nonempty(),
});
const post = z.object({
  id: z.string().min(1),
  channelId: z.string().min(1),
  channelService: z.string(),
  status: z.literal("sent"),
  dueAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  metricsUpdatedAt: z.string().nullable(),
  metrics: z
    .array(z.object({ type: z.string(), unit: z.string(), value: z.number().nullable() }))
    .nullable(),
});
export const page = z.object({
  edges: z.array(z.object({ node: post })),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
});

const content = z.array(z.object({ type: z.literal("text"), text: z.string() }));
async function read<S extends z.ZodType>(
  name: "get_account" | "list_posts",
  input: Record<string, z.JSONType>,
  schema: S,
  signal: AbortSignal,
) {
  const token = process.env.BUFFER_API_KEY;
  const fail = () => Result.err(mcpFailure("Buffer"));
  if (!token) return fail();
  return withMcp(
    "Buffer",
    signal,
    async () => ({
      type: "http",
      url: bufferUrl,
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
    }),
    async (client) => {
      const response = await client.callTool({
        name,
        arguments: input,
        options: { signal, timeout: 20_000 },
      });
      if (response.isError) return fail();
      // The second MCP content block reports the API quota, not another page.
      const first = content.safeParse(response.content).data?.[0];
      const structured = schema.safeParse(response.structuredContent);
      if (structured.success) return Result.ok(structured.data);
      const result = stored(schema).safeParse(first?.text);
      if (!result.success) console.warn("Buffer MCP invalid response", name);
      return result.success ? Result.ok(result.data) : fail();
    },
  );
}

/** ID-only operations must never reach a second Buffer tenant outside the approved account. */
export async function assertAccountScope(
  signal: AbortSignal,
): Promise<Result<string[], KnownError>> {
  const allowed = allowedOrganizations();
  if (Result.isError(allowed)) return Result.err(allowed.error);
  const result = await read("get_account", {}, account, signal);
  if (result.isErr()) return Result.err(result.error);
  const ids = result.value.organizations.map((org) => org.organizationId);
  return ids.every((id) => allowed.value.includes(id))
    ? Result.ok(ids)
    : Result.err(
        new InvalidInput({ subject: "Buffer account", issues: ["Unexpected organization"] }),
      );
}

/** Read only published posts and their original metric values through the official Buffer MCP. */
export function sentPosts(organizationId: string, after: string | undefined, signal: AbortSignal) {
  return read(
    "list_posts",
    {
      organizationId,
      first: 100,
      status: ["sent"],
      includeMetrics: true,
      sort: [{ field: "dueAt", direction: "desc" }],
      ...(after && { after }),
    },
    page,
    signal,
  );
}
