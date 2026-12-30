/** @fileoverview The caller authorizes research. Evidence determines where an answer belongs. */

import { Engine, module as rules } from "@rayhanadev/verdex";
import { includesChannel } from "@wack/discord/ids.ts";
import { discordId, channelIds } from "@wack/discord/ids.ts";
import { Result } from "better-result";
import { z } from "zod";

export { discordId, channelIds };

export const capability = z.enum([
  "public.read",
  "public.create",
  "history.search",
  "organization.read",
  "organization.draft",
  "organization.write",
  "workspace.virtual",
  "workspace.native",
  "memory.propose",
  "memory.review",
]);
export type Capability = z.output<typeof capability>;

const policy = z.strictObject({
  environment: z.enum(["social", "community", "help", "organizer", "project"]),
  initiative: z.enum(["off", "observe", "suggest", "assist"]),
  memory: z.enum(["ephemeral", "review", "project"]),
  projectScope: z.enum(["thread", "parent"]).optional(),
  capabilities: z.array(capability).refine((values) => values.length === new Set(values).size),
  cooldownSeconds: z.int().nonnegative(),
  dailyBudget: z.int().nonnegative(),
});
export type ChannelPolicy = z.output<typeof policy>;
export type Principal =
  | { kind: "member"; userId: string }
  | { kind: "routine"; routineId: string; occurrenceId: string };
const audience = z.enum(["public", "organizers"]);
export type Audience = z.output<typeof audience>;

const access = new Engine().add(
  rules("access", {
    input: z.object({ organizer: z.boolean(), audience, source: audience }),
  })
    .default("investigate", false)
    .when("investigate", ({ input }) => input.source === "public" || input.organizer)
    .default("disclose", false)
    .when(
      "disclose",
      ({ input }) =>
        input.source === "public" || (input.organizer && input.audience === "organizers"),
    ),
);

/** Both decisions presume an authenticated guild member with a valid tool and provider scope. */
export function permits(
  action: "investigate" | "disclose",
  organizer: boolean,
  destination: Audience,
  source: Audience,
) {
  const input = { organizer, audience: destination, source };
  const result =
    action === "investigate"
      ? access.evaluate("access.investigate", { input })
      : access.evaluate("access.disclose", { input });
  return result.ok && result.decision.defined && result.decision.result;
}

export const channelPolicies = z
  .string()
  .transform((raw) => {
    const parsed = Result.try((): unknown => JSON.parse(raw));
    return Result.isOk(parsed) ? parsed.value : raw;
  })
  .pipe(z.record(discordId, policy));

export const policySettings = z
  .object({
    DISCORD_CHANNEL_IDS: channelIds.refine((ids) => ids.length > 0).default(["*"]),
    ORGANIZER_CHANNEL_IDS: channelIds.default([]),
    WACK_CHANNEL_POLICY: channelPolicies.optional(),
  })
  .refine(
    (value) =>
      value.ORGANIZER_CHANNEL_IDS.every((id) => includesChannel(value.DISCORD_CHANNEL_IDS, id)),
    {
      path: ["ORGANIZER_CHANNEL_IDS"],
      message: "Organizer channels must be within the configured scope.",
    },
  )
  .refine(
    (value) =>
      Object.entries(value.WACK_CHANNEL_POLICY ?? {}).every(
        ([id, policy]) =>
          includesChannel(value.DISCORD_CHANNEL_IDS, id) &&
          (policy.environment !== "organizer" || value.ORGANIZER_CHANNEL_IDS.includes(id)),
      ),
    {
      path: ["WACK_CHANNEL_POLICY"],
      message: "Each channel policy must match its channel configuration.",
    },
  );

interface PolicySettings {
  DISCORD_CHANNEL_IDS: readonly string[];
  ORGANIZER_CHANNEL_IDS: readonly string[];
  WACK_CHANNEL_POLICY?: z.output<typeof channelPolicies> | undefined;
}

/** An explicit channel policy overrides the defaults for its audience. */
export function channelPolicy(
  parent: string,
  settings: PolicySettings | undefined = policySettings.safeParse(process.env).data,
  verifiedOrganizer = false,
): ChannelPolicy {
  const disabled: ChannelPolicy = {
    environment: "community",
    initiative: "off",
    memory: "ephemeral",
    capabilities: [],
    cooldownSeconds: 0,
    dailyBudget: 0,
  };
  if (!settings || !includesChannel(settings.DISCORD_CHANNEL_IDS, parent)) return disabled;
  const organizer =
    settings.ORGANIZER_CHANNEL_IDS.includes(parent) ||
    (verifiedOrganizer && settings.DISCORD_CHANNEL_IDS.includes("*"));
  const custom = settings.WACK_CHANNEL_POLICY?.[parent];
  if (custom?.environment === "organizer" && !organizer) return disabled;
  if (custom) return custom;
  const defaults: Capability[] = ["public.read", "public.create"];
  if (organizer && !settings.DISCORD_CHANNEL_IDS.includes("*"))
    defaults.push("organization.read", "workspace.virtual");
  else if (organizer)
    defaults.push(
      "organization.read",
      "organization.draft",
      "organization.write",
      "history.search",
      "workspace.virtual",
      "workspace.native",
    );
  else if (settings.DISCORD_CHANNEL_IDS.includes("*")) defaults.push("workspace.virtual");
  return {
    ...disabled,
    environment: organizer
      ? "organizer"
      : defaults.includes("workspace.virtual")
        ? "project"
        : "community",
    capabilities: defaults,
  };
}

/** A channel moved to a social environment cannot retain its organizer sessions. */
export function organizerDestination(
  parent: string,
  settings: PolicySettings | undefined = policySettings.safeParse(process.env).data,
): boolean {
  if (!settings || !includesChannel(settings.DISCORD_CHANNEL_IDS, parent)) return false;
  if (settings.DISCORD_CHANNEL_IDS.includes("*") && !settings.WACK_CHANNEL_POLICY?.[parent])
    return true;
  if (!settings.ORGANIZER_CHANNEL_IDS.includes(parent)) return false;
  const { environment } = channelPolicy(parent, settings);
  return environment === "organizer" || environment === "project";
}

/** A public review can target project proposals only. Discord must authenticate the reviewer. */
export function publicProjectReview(
  parent: string,
  settings: PolicySettings | undefined = policySettings.safeParse(process.env).data,
): boolean {
  if (!settings || settings.ORGANIZER_CHANNEL_IDS.includes(parent)) return false;
  const channel = channelPolicy(parent, settings);
  return (
    channel.environment === "project" &&
    channel.memory === "project" &&
    channel.capabilities.includes("memory.propose") &&
    channel.capabilities.includes("memory.review")
  );
}

interface Scope {
  principal: Principal;
  organizer?: boolean;
  audience: Audience;
  channel: ChannelPolicy;
  workflow: readonly Capability[];
  provider: readonly Capability[];
}

function allowedByPrincipal(scope: Scope, name: Capability) {
  const { principal, channel } = scope;
  const open = name === "public.read" || name === "public.create";
  if (principal.kind === "routine")
    return (
      open &&
      !!principal.routineId &&
      !!principal.occurrenceId &&
      ["suggest", "assist"].includes(channel.initiative) &&
      channel.dailyBudget > 0
    );
  if (!discordId.safeParse(principal.userId).success) return false;
  if (name === "public.read" || name === "history.search" || name === "organization.read")
    return permits(
      "investigate",
      !!scope.organizer,
      scope.audience,
      name === "organization.read" ? "organizers" : "public",
    );
  return canAct(scope, name);
}

function canAct(scope: Scope, name: Capability) {
  const { channel } = scope;
  if (name === "public.create" || name === "workspace.native") return true;
  if (name === "workspace.virtual" && scope.audience === "public")
    return (
      channel.environment === "project" &&
      channel.capabilities.includes("public.create") &&
      scope.workflow.includes("public.create") &&
      scope.provider.includes("public.create")
    );
  if (name === "memory.propose" || name === "memory.review") {
    if (channel.memory === "ephemeral") return false;
    if (
      name === "memory.propose" &&
      channel.environment === "project" &&
      channel.memory === "project"
    )
      return true;
  }
  return (
    permits("disclose", !!scope.organizer, scope.audience, "organizers") &&
    (channel.environment === "organizer" || channel.environment === "project")
  );
}

/** Scheduled work cannot inherit a member role, even if a speaker triggered it. */
export function effectiveCapabilities(scope: Scope): Capability[] {
  return capability.options.filter(
    (name) =>
      (scope.channel.capabilities.includes(name) ||
        ((name === "history.search" ||
          (name === "organization.read" && scope.audience === "public")) &&
          scope.channel.capabilities.includes("public.read"))) &&
      scope.workflow.includes(name) &&
      scope.provider.includes(name) &&
      allowedByPrincipal(scope, name),
  );
}
