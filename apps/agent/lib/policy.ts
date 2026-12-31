/** @fileoverview The requester determines evidence access. Actions have separate grants. */

import { Engine, module as rules } from "@rayhanadev/verdex";
import { DISCORD_IDS } from "@wack/discord/constants.ts";
import { includesChannel } from "@wack/discord/ids.ts";
import { discordId, channelIds } from "@wack/discord/ids.ts";
import { guildId, organizerRole, projectServices } from "@wack/discord/members.ts";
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
  cooldownSeconds: z.int().nonnegative(),
  dailyBudget: z.int().nonnegative(),
});
export type ChannelPolicy = z.output<typeof policy>;
export type Principal =
  | { kind: "member"; userId: string }
  | { kind: "routine"; routineId: string; occurrenceId: string };
const audience = z.enum(["public", "organizers"]);
export type Audience = z.output<typeof audience>;

const role = z.enum(["member", "organizer", "admin", "routine"]);
const resource = z.enum(["public", "personal", "team", "admin"]);
const effect = z.enum([
  "read",
  "edit",
  "write",
  "communication",
  "destructive",
  "membership",
  "dns",
  "blast",
]);
const input = z.strictObject({ role, resource, effect, target: z.boolean() });
type Role = z.output<typeof role>;
type Resource = z.output<typeof resource>;
type Effect = z.output<typeof effect>;
const grants = {
  member: ["public", "personal"],
  organizer: ["public", "personal", "team"],
  admin: ["public", "personal", "team", "admin"],
  routine: ["public"],
} satisfies Record<Role, Resource[]>;

/** Both the durable receipt and the live decision use these same effect facts. */
export const review = z.enum(["requester", "second-party"]);
export const risk = z.enum(["write", "communication", "high-impact"]);
function classified(op: Effect) {
  if (op === "destructive" || op === "membership" || op === "blast") return "high-impact";
  return op === "communication" ? "communication" : "write";
}
function requiredReview(value: z.output<typeof risk>) {
  return value === "high-impact" ? "second-party" : "requester";
}
function adminOnly(scope: Resource, op: Effect) {
  return scope === "admin" || op === "membership" || op === "dns";
}
function reviewDecision(scope: Resource, op: Effect) {
  if (requiredReview(classified(op)) === "requester") return "ask_requester";
  return adminOnly(scope, op) ? "ask_second_admin" : "ask_second_organizer";
}

/** Describe the reviewer for an eligible operation without authorizing a caller. */
export function approvalNote(resource: Resource, operation: Effect) {
  const policy = reviewDecision(resource, operation);
  if (policy === "ask_second_admin") return "Requires a second admin.\n";
  if (policy === "ask_second_organizer") return "Requires a second organizer.\n";
  return "";
}

const access = new Engine()
  .add(
    rules("access", { input })
      .default("decision", "deny")
      .complete("decision", ({ input: op }) => {
        const needed = adminOnly(op.resource, op.effect)
          ? "admin"
          : op.effect === "blast"
            ? "team"
            : op.resource;
        if (!op.target || !grants[op.role].some((value) => value === needed)) return "deny";
        if (op.effect === "read") return "allow";
        if (op.role === "routine") return "deny";
        if (op.effect === "edit") return "allow";
        return reviewDecision(op.resource, op.effect);
      }),
  )
  .add(
    rules("change", { input: z.strictObject({ effect }) })
      .default("risk", "high-impact")
      .complete("risk", ({ input: op }) => classified(op.effect)),
  )
  .add(
    rules("roleTarget", { input: z.strictObject({ id: discordId }) })
      .default("valid", false)
      .complete(
        "valid",
        ({ input: target }) =>
          ![guildId, organizerRole, projectServices, DISCORD_IDS.roles.ADMIN].some(
            (id) => id === target.id,
          ),
      ),
  )
  .add(
    rules("review", { input: z.strictObject({ risk }) })
      .default("by", "second-party")
      .complete("by", ({ input: change }) => requiredReview(change.risk)),
  )
  .add(
    rules("approval", { input: z.strictObject({ same: z.boolean(), review }) })
      .default("valid", false)
      .complete(
        "valid",
        ({ input: approval }) => approval.same === (approval.review === "requester"),
      ),
  );

/** The adapter describes the actual effect. It cannot select its approver. */
export function decide(actor: Role, scope: Resource, operation: Effect = "read", target = true) {
  const result = access.evaluate("access.decision", {
    input: { role: actor, resource: scope, effect: operation, target },
  });
  return result.ok && result.decision.defined ? result.decision.result : "deny";
}

/** Serialize the policy for an eligible caller. Execution still checks the live actor. */
export function actionRisk(operation: Exclude<Effect, "read">) {
  const checked = access.evaluate("change.risk", { input: { effect: operation } });
  const risk = checked.ok && checked.decision.defined ? checked.decision.result : undefined;
  return risk === "write" || risk === "communication" ? risk : "high-impact";
}

/** The bot never manages its own trust anchors or service roles. */
export function allowedRole(id: string) {
  const checked = access.evaluate("roleTarget.valid", { input: { id } });
  return checked.ok && checked.decision.defined && checked.decision.result;
}

/** Project the saved policy onto Discord cards and check the same policy on resume. */
export function reviewer(value: z.output<typeof risk>) {
  const checked = access.evaluate("review.by", { input: { risk: value } });
  return checked.ok && checked.decision.defined && checked.decision.result === "requester"
    ? "requester"
    : "second-party";
}

/** Approval identity is independent of the provider and must survive a restart. */
export function approvalMatches(same: boolean, required: z.output<typeof review>) {
  const checked = access.evaluate("approval.valid", { input: { same, review: required } });
  return checked.ok && checked.decision.defined && checked.decision.result;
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
  .pipe(
    z.record(
      discordId,
      z.preprocess((entry) => {
        if (!(entry instanceof Object) || !Object.hasOwn(entry, "capabilities")) return entry;
        return Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "capabilities"));
      }, policy),
    ),
  );

export const policySettings = z
  .object({
    DISCORD_CHANNEL_IDS: channelIds.refine((ids) => ids.length > 0).default(["*"]),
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
  WACK_CHANNEL_POLICY?: z.output<typeof channelPolicies> | undefined;
}

/** Channel settings govern participation and retention. Legacy capability lists do not grant access. */
export function channelPolicy(
  parent: string,
  settings: PolicySettings | undefined = policySettings.safeParse(process.env).data,
): ChannelPolicy {
  const defaults: ChannelPolicy = {
    environment: "community",
    initiative: "off",
    memory: "ephemeral",
    cooldownSeconds: 0,
    dailyBudget: 0,
  };
  if (!settings || !includesChannel(settings.DISCORD_CHANNEL_IDS, parent)) return defaults;
  return {
    ...defaults,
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

interface Scope {
  principal: Principal;
  organizer?: boolean;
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
  const { principal } = scope;
  return capability.options.filter((name) => {
    if (!scope.workflow.includes(name) || !scope.provider.includes(name)) return false;
    if (principal.kind === "routine")
      return (
        decide("routine", resources[name]) === "allow" &&
        (name === "public.read" || name === "public.create") &&
        !!principal.routineId &&
        !!principal.occurrenceId
      );
    return (
      decide(
        scope.organizer ? "organizer" : "member",
        resources[name],
        "read",
        discordId.safeParse(principal.userId).success,
      ) === "allow"
    );
  });
}
