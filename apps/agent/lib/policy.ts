/** @fileoverview The requester determines evidence access. Actions have separate grants. */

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
  capabilities: z
    .array(capability)
    .refine((values) => values.length === new Set(values).size)
    .default(["public.read", "public.create"]),
  cooldownSeconds: z.int().nonnegative(),
  dailyBudget: z.int().nonnegative(),
});
export type ChannelPolicy = z.output<typeof policy>;
export type Principal =
  | { kind: "member"; userId: string }
  | { kind: "routine"; routineId: string; occurrenceId: string };
const audience = z.enum(["public", "organizers"]);
export type Audience = z.output<typeof audience>;

const role = z.enum(["member", "organizer", "admin"]);
const resource = z.enum(["public", "personal", "team", "admin"]);
const approval = z.enum(["allow", "ask_requester", "ask_second_organizer", "ask_second_admin"]);
const input = z.strictObject({ role, resource, approval, target: z.boolean() });
type Role = z.output<typeof role>;
type Resource = z.output<typeof resource>;
type Approval = z.output<typeof approval>;
const grants = {
  member: ["public", "personal"],
  organizer: ["public", "personal", "team"],
  admin: ["public", "personal", "team", "admin"],
} satisfies Record<Role, Resource[]>;
const access = new Engine().add(
  rules("access", { input })
    .default("decision", "deny")
    .complete("decision", ({ input: request }) => {
      return request.target && grants[request.role].some((value) => value === request.resource)
        ? request.approval
        : "deny";
    }),
);

/** The caller supplies a verified role and the adapter supplies ownership and effect. */
export function decide(
  actor: Role,
  scope: Resource,
  approvalRule: Approval = "allow",
  target = true,
) {
  const result = access.evaluate("access.decision", {
    input: { role: actor, resource: scope, approval: approvalRule, target },
  });
  return result.ok && result.decision.defined ? result.decision.result : "deny";
}

/** Discovery and replies follow the same role. */
export function permits(organizer: boolean, source: Audience) {
  return (
    decide(organizer ? "organizer" : "member", source === "public" ? "public" : "team") === "allow"
  );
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
      Object.keys(value.WACK_CHANNEL_POLICY ?? {}).every((id) =>
        includesChannel(value.DISCORD_CHANNEL_IDS, id),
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

/** Channel settings govern participation and retention. Legacy capability lists do not grant access. */
export function channelPolicy(
  parent: string,
  settings: PolicySettings | undefined = policySettings.safeParse(process.env).data,
  _legacy = false,
): ChannelPolicy {
  const defaults: ChannelPolicy = {
    environment: "community",
    initiative: "off",
    memory: "ephemeral",
    capabilities: [],
    cooldownSeconds: 0,
    dailyBudget: 0,
  };
  if (!settings || !includesChannel(settings.DISCORD_CHANNEL_IDS, parent)) return defaults;
  return {
    ...defaults,
    capabilities: ["public.read", "public.create"],
    ...settings.WACK_CHANNEL_POLICY?.[parent],
  };
}

/** The rollout selects the channels where the gateway participates. */
export function participates(
  parent: string,
  settings: PolicySettings | undefined = policySettings.safeParse(process.env).data,
) {
  return !!settings && includesChannel(settings.DISCORD_CHANNEL_IDS, parent);
}

/** Public projects can collect proposals for team review. */
export function publicProjectReview(
  parent: string,
  settings: PolicySettings | undefined = policySettings.safeParse(process.env).data,
) {
  return channelPolicy(parent, settings).memory === "project";
}

interface Scope {
  principal: Principal;
  organizer?: boolean;
  audience: Audience;
  channel: ChannelPolicy;
  workflow: readonly Capability[];
  provider: readonly Capability[];
}

const resources = {
  "public.read": "public",
  "public.create": "public",
  "history.search": "public",
  "workspace.virtual": "personal",
  "workspace.native": "public",
  "memory.propose": "public",
  "memory.review": "team",
  "organization.read": "team",
  "organization.draft": "team",
  "organization.write": "team",
} satisfies Record<Capability, Resource>;

/** A scheduled responsibility has a fixed public grant and cannot inherit a speaker. */
export function effectiveCapabilities(scope: Scope): Capability[] {
  const { principal, channel } = scope;
  return capability.options.filter((name) => {
    if (!scope.workflow.includes(name) || !scope.provider.includes(name)) return false;
    if (principal.kind === "routine")
      return (
        channel.capabilities.includes(name) &&
        (name === "public.read" || name === "public.create") &&
        !!principal.routineId &&
        !!principal.occurrenceId &&
        ["suggest", "assist"].includes(channel.initiative) &&
        channel.dailyBudget > 0
      );
    return (
      decide(
        scope.organizer ? "organizer" : "member",
        resources[name],
        "allow",
        discordId.safeParse(principal.userId).success,
      ) === "allow"
    );
  });
}
