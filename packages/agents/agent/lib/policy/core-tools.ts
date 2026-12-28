/** @fileoverview Root tools check configuration and permissions again when a caller invokes them. */
import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import {
  Forbidden,
  RateLimited,
  Transient,
  UpstreamError,
  httpStatusOf,
  serializeError,
} from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import type { SessionAuthContext } from "eve/context";
import type { ToolContext } from "eve/tools";

import { env } from "../../env.ts";
import { CORE_TOOL_DESCRIPTORS, type CoreToolName } from "../descriptors.ts";
import { isGlobalConfigConnectionConfigured } from "../global-config.ts";
import { decideCapability } from "./engine.ts";
import { requirePrincipal } from "./principal.ts";
import { readBudgetContext } from "./stores.ts";

function integrationConfigured(
  name: CoreToolName,
  current: SessionAuthContext | null | undefined,
): boolean {
  const canAttach = env.ARTIFACT_READ_WRITE_TOKEN !== undefined;
  switch (name) {
    case "commit_overflow_pfp":
      return (
        canAttach &&
        env.DISCORD_BOT_TOKEN !== undefined &&
        current?.authenticator === "discord" &&
        current.attributes.guildId === DISCORD_GUILD_ID &&
        Boolean(current.attributes.discordDispatchId)
      );
    case "render_chart":
      return canAttach;
    case "publish_artifact":
      return (
        env.ARTIFACT_READ_WRITE_TOKEN !== undefined &&
        env.ARTIFACT_PUBLIC_READ_WRITE_TOKEN !== undefined
      );
    case "alexandria":
      return (
        env.ALEXANDRIA_WACK_TOKEN !== undefined &&
        current?.authenticator === "discord" &&
        current.attributes.guildId === DISCORD_GUILD_ID &&
        current.attributes.source === "chat" &&
        current.attributes.approvalRequesterId === undefined &&
        Array.isArray(current.attributes.memberRoles) &&
        current.attributes.memberRoles.includes(DISCORD_IDS.roles.ORGANIZER)
      );
    case "web_search":
      return env.EXA_API_KEY !== undefined && current?.attributes.alexandriaRequested !== "1";
    case "resolve_organizer":
      return (
        env.GLOBAL_CONFIG !== undefined && isGlobalConfigConnectionConfigured(env.GLOBAL_CONFIG)
      );
    case "create_phack_link":
      return env.PHACK_TOKEN !== undefined;
    case "list_audit_log":
      // Startup requires a Turso database URL.
      return true;
  }
}

/** Only advertise tools the current caller can reach. */
export function isCoreToolVisible(
  name: CoreToolName,
  current: SessionAuthContext | null | undefined,
): boolean {
  if (!integrationConfigured(name, current)) return false;
  const principal = requirePrincipal(current);
  if (Result.isError(principal)) return false;
  const decision = decideCapability(principal.value, CORE_TOOL_DESCRIPTORS[name]);
  return !Result.isError(decision) && decision.value.discover;
}

/** Check the current caller and budget before tool execution, even if discovery succeeded earlier. */
export async function authorizeCoreTool(name: CoreToolName, ctx: ToolContext) {
  if (!integrationConfigured(name, ctx.session.auth.current)) {
    return {
      allowed: false,
      output: {
        ok: false,
        error: serializeError(
          new UpstreamError({
            service: name,
            status: 503,
            detail: "integration is not configured",
          }),
        ),
      },
    } as const;
  }

  const principal = requirePrincipal(ctx.session.auth.current);
  if (Result.isError(principal)) {
    return {
      allowed: false,
      output: { ok: false, error: serializeError(principal.error) },
    } as const;
  }
  const decision = decideCapability(
    principal.value,
    CORE_TOOL_DESCRIPTORS[name],
    await readBudgetContext(principal.value, "core tool"),
  );
  if (Result.isError(decision)) {
    return {
      allowed: false,
      output: { ok: false, error: serializeError(decision.error) },
    } as const;
  }
  if (!decision.value.execute) {
    const descriptor = CORE_TOOL_DESCRIPTORS[name];
    const error =
      decision.value.denial === "budget"
        ? new Forbidden({
            required: "available daily token budget",
            actual: "exhausted",
            subject: name,
          })
        : decision.value.denial === "confirmation"
          ? new Forbidden({
              required: "a confirmation-free scheduled action",
              actual: "confirmation required",
              subject: name,
            })
          : new Forbidden({
              required: descriptor.minRole,
              actual: principal.value.role,
              subject: name,
            });
    return { allowed: false, output: { ok: false, error: serializeError(error) } } as const;
  }
  return { allowed: true, principal: principal.value } as const;
}

/** Convert arbitrary upstream throws without echoing URLs, credentials, bodies, or stacks. */
export function coreToolFailure(service: string, cause: unknown) {
  const status = httpStatusOf(cause);
  const error =
    status === 429
      ? new RateLimited({ service, retryAfterMs: 1_000 })
      : status !== undefined && status >= 500
        ? new Transient({ operation: `${service} request`, detail: "upstream unavailable" })
        : new UpstreamError({ service, status: status ?? 500, detail: "request failed" });
  return { ok: false, error: serializeError(error) } as const;
}
