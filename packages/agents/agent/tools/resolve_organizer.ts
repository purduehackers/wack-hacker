import { UpstreamError } from "@repo/shared/errors";
import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { env } from "../env.ts";
import { readGlobalConfigItems } from "../lib/global-config.ts";
import { authorizeCoreTool, coreToolFailure, isCoreToolVisible } from "../lib/policy/core-tools.ts";
import { guardToolExecution } from "../lib/serialization.ts";

const ORGANIZER_KEY_PREFIX = "organizer_";

const organizerPlatformSchema = z.enum([
  "discord",
  "linear",
  "notion",
  "sentry",
  "github",
  "figma",
]);

const organizerSchema = z.strictObject({
  name: z.string(),
  slug: z.string(),
  aliases: z.array(z.string()).optional(),
  linear: z.string().optional(),
  notion: z.string().optional(),
  sentry: z.string().optional(),
  github: z.string().optional(),
  figma: z.string().optional(),
});

export const resolveOrganizerInputSchema = z.strictObject({
  name: z.string().describe("Organizer's name, handle, alias, or Discord user ID"),
  platform: organizerPlatformSchema
    .optional()
    .describe("If set, returns just that platform's ID; otherwise returns all known IDs."),
});

/** Resolve a Discord ID first, then look up handles and aliases without regard to case. */
export async function resolveOrganizer(input: z.output<typeof resolveOrganizerInputSchema>) {
  const trimmed = input.name.trim();
  if (!trimmed) return Result.ok({ found: false } as const);
  if (env.GLOBAL_CONFIG === undefined) {
    return Result.err(
      new UpstreamError({
        service: "Global Config",
        status: 503,
        detail: "organizer roster is not configured",
      }),
    );
  }

  const items = await readGlobalConfigItems(env.GLOBAL_CONFIG);
  if (Result.isError(items)) return Result.err(items.error);
  const organizerEntries = Object.entries(items.value).flatMap(([key, value]) => {
    if (!key.startsWith(ORGANIZER_KEY_PREFIX)) return [];
    const parsed = organizerSchema.safeParse(value);
    return parsed.success
      ? [{ discord: key.slice(ORGANIZER_KEY_PREFIX.length), ...parsed.data }]
      : [];
  });

  const lower = trimmed.toLowerCase();
  const organizer =
    organizerEntries.find((entry) => entry.discord === trimmed) ??
    organizerEntries.find(
      (entry) =>
        entry.slug.toLowerCase() === lower ||
        entry.name.toLowerCase() === lower ||
        Boolean(entry.aliases?.some((alias) => alias.toLowerCase() === lower)),
    );
  if (organizer === undefined) return Result.ok({ found: false } as const);

  if (input.platform !== undefined) {
    return Result.ok({
      found: true,
      name: organizer.name,
      platform: input.platform,
      id: organizer[input.platform] ?? wireNull,
    } as const);
  }

  return Result.ok({ found: true, ...organizer } as const);
}

export default defineDynamic((ctx) => {
  if (!isCoreToolVisible("resolve_organizer", ctx.session.auth.current)) return wireNull;
  return defineTool({
    description:
      "Resolve a Purdue Hackers organizer by name or alias to their authoritative platform user IDs (Discord, Linear, Notion, Sentry, GitHub, Figma). Call this before any platform-specific user search whenever the user refers to someone by name. Returns found:false if no organizer matches.",
    inputSchema: resolveOrganizerInputSchema,
    execute: async (input, toolCtx) =>
      guardToolExecution(async () => {
        const authorization = await authorizeCoreTool("resolve_organizer", toolCtx);
        if (!authorization.allowed) return authorization.output;
        const result = await resolveOrganizer(input);
        return result.isErr() ? coreToolFailure("Global Config", result.error) : result.value;
      }),
  });
});
