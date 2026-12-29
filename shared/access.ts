/** @fileoverview Eve authenticates the speaker. Discord owns current membership and visibility. */
import { setTimeout } from "node:timers/promises";

import { Result } from "better-result";
import type { DynamicContext } from "eve/connections";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

import {
  capability,
  type Capability,
  channelPolicy,
  discordId,
  effectiveCapabilities,
  organizerDestination,
  policySettings,
  publicProjectReview,
} from "./policy.ts";
import type { Subject } from "./wire.ts";

export const guildId = "772576325897945119";
export const organizerRole = "1012751663322382438";
export const projectServices = "809628659253248000";
const coordinates = z.object({
  authenticator: z.literal("discord"),
  principalType: z.literal("user"),
  principalId: discordId,
  attributes: z.object({
    guildId: z.literal(guildId),
    organizer: z.literal(["true", "false"]),
    channelId: discordId,
    threadId: discordId,
  }),
});
type Credentials = SessionAuthContext | null | undefined;
type Session = DynamicContext["session"]["auth"];

/** Only the gateway's authenticated delivery may set these attributes. */
export function discordAuth(
  subject: Pick<Subject, "owner" | "parent" | "thread" | "organizer">,
): SessionAuthContext {
  return {
    authenticator: "discord",
    principalType: "user",
    principalId: subject.owner,
    attributes: {
      guildId,
      organizer: String(subject.organizer),
      channelId: subject.parent,
      threadId: subject.thread,
    },
  };
}

/** Provider discovery must also check its own credential and restrict the available tools. */
export function capabilities(auth: Credentials): Capability[] {
  const subject = coordinates.safeParse(auth).data;
  if (!subject) return [];
  const { channelId, organizer } = subject.attributes;
  const settings = policySettings.safeParse(process.env).data;
  if (!settings) return [];
  const privateChannel = organizerDestination(channelId, settings);
  if (organizer === "true" && !privateChannel) return [];
  return effectiveCapabilities({
    principal: { kind: "member", userId: subject.principalId },
    organizer: organizer === "true",
    channel: channelPolicy(channelId, settings),
    audience: privateChannel ? "organizers" : "public",
    workflow: capability.options,
    provider: capability.options.filter(
      (name) => name !== "workspace.native" || process.env.WACK_NATIVE_SANDBOX === "1",
    ),
  });
}

/** An application principal has no member credentials, even if given role-like attributes. */
export function hasCapability(auth: Credentials, name: Capability): boolean {
  return capabilities(auth).includes(name);
}

/** Eve can accept a new caller mid-turn. That caller cannot take over the requester's tools. */
export function sessionCapability(auth: Session, name: Capability): boolean {
  const { current, initiator, steeredBy } = auth;
  return (
    !!current &&
    !!initiator &&
    !steeredBy?.length &&
    current.principalId === initiator.principalId &&
    current.attributes.channelId === initiator.attributes.channelId &&
    current.attributes.threadId === initiator.attributes.threadId &&
    current.attributes.organizer === initiator.attributes.organizer &&
    hasCapability(initiator, name) &&
    hasCapability(current, name)
  );
}

export type DiscordReader = (path: string) => Promise<unknown>;

/** Authorization headers must never follow a redirect or reach a caller-selected origin. */
export async function discordRead(path: string, unavailable?: () => void): Promise<unknown> {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (
    !token ||
    !/^\/(?:users\/@me|guilds\/\d+\/(?:roles|members\/\d+)|channels\/\d+(?:\/messages\/\d+)?)$/u.test(
      path,
    )
  )
    return {};
  const result = await Result.tryPromise(async (): Promise<unknown> => {
    const signal = AbortSignal.timeout(5500);
    const url = "https://discord.com/api/v10" + path;
    const options = {
      headers: { authorization: "Bot " + token },
      signal,
      redirect: "error",
      cache: "no-store",
    } as const;
    let response = await fetch(url, options);
    for (let attempt = 0; response.status === 429 && attempt < 3; attempt++) {
      const seconds = Number(
        response.headers.get("Retry-After") ?? response.headers.get("X-RateLimit-Reset-After"),
      );
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 4) break;
      await response.body?.cancel();
      await setTimeout(Math.ceil(seconds * 1000) + 50, undefined, { signal });
      response = await fetch(url, options);
    }
    if (response.status === 429 || response.status >= 500 || response.status === 408) {
      unavailable?.();
      console.warn("Discord permission read deferred", response.status);
    }
    if (!response.ok) return {};
    return response.json();
  });
  if (Result.isOk(result)) return result.value;
  unavailable?.();
  return {};
}

const bits = z
  .string()
  .regex(/^\d{1,40}$/u)
  .transform(BigInt);
const overwrite = z.object({ id: discordId, type: z.literal([0, 1]), allow: bits, deny: bits });
export const roles = z.array(
  z.object({
    id: discordId,
    permissions: bits,
    tags: z.object({ bot_id: discordId.optional() }).optional(),
  }),
);
const member = z.object({
  user: z.object({ id: discordId, bot: z.boolean().optional() }),
  roles: z.array(discordId),
  pending: z.boolean().optional(),
});
export const parentChannel = z.object({
  id: discordId,
  guild_id: z.literal(guildId),
  type: z.literal(0),
  permission_overwrites: z.array(overwrite),
});
const publicThread = z.object({
  id: discordId,
  guild_id: z.literal(guildId),
  type: z.literal(11),
  parent_id: discordId,
});
export const botIdentity = z.object({ id: discordId, bot: z.literal(true) });
type Overwrites = z.output<typeof overwrite>[];
const view = 1n << 10n;
const administrator = 1n << 3n;

/** Discord applies @everyone, then combined role overrides, then individual overrides. */
function canView(
  user: z.output<typeof member>,
  guildRoles: z.output<typeof roles>,
  entries: Overwrites,
  required: bigint,
) {
  const assigned = new Set([guildId, ...user.roles]);
  const active = guildRoles.filter((role) => assigned.has(role.id));
  if (active.length !== assigned.size) return false;
  const base = active.reduce((permissions, role) => permissions | role.permissions, 0n);
  if (base & administrator) return true;
  const apply = (permissions: bigint, relevant: Overwrites) => {
    const deny = relevant.reduce((mask, entry) => mask | entry.deny, 0n);
    const allow = relevant.reduce((mask, entry) => mask | entry.allow, 0n);
    return (permissions & ~deny) | allow;
  };
  const everyone = apply(
    base,
    entries.filter((entry) => entry.type === 0 && entry.id === guildId),
  );
  const granted = apply(
    everyone,
    entries.filter((entry) => entry.type === 0 && entry.id !== guildId && assigned.has(entry.id)),
  );
  const individual = entries.filter((entry) => entry.type === 1 && entry.id === user.user.id);
  return (apply(granted, individual) & required) === required;
}

/** Starship Bots shares the Wack project room. That role cannot grant organizer authority. */
export function organizerAudience(
  entries: Overwrites,
  guildRoles: z.output<typeof roles>,
  bot: string,
  parentId?: string,
) {
  const botRoles = guildRoles.filter((role) => role.tags?.bot_id === bot);
  const approved =
    parentId === "1463772489380401310" &&
    bot === "1587315053214965762" &&
    guildRoles.some((role) => role.id === projectServices);
  return (
    entries.some((entry) => entry.type === 0 && entry.id === guildId && !!(entry.deny & view)) &&
    entries.every(
      (entry) =>
        !(entry.allow & view) ||
        (entry.type === 1
          ? entry.id === bot
          : entry.id === organizerRole ||
            (approved && entry.id === projectServices) ||
            botRoles.some((role) => role.id === entry.id)),
    )
  );
}

async function currentAccess(
  subject: z.output<typeof coordinates>,
  history: boolean,
  read: DiscordReader,
  review = false,
) {
  const { channelId, threadId, organizer } = subject.attributes;
  const clientId = discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID).data;
  if (!clientId) return false;
  const [identity, membership, allRoles, room, destination, botMember] = await Promise.all([
    read("/users/@me"),
    read("/guilds/" + guildId + "/members/" + subject.principalId),
    read("/guilds/" + guildId + "/roles"),
    read("/channels/" + channelId),
    threadId === channelId ? undefined : read("/channels/" + threadId),
    history ? read("/guilds/" + guildId + "/members/" + clientId) : undefined,
  ]);
  const self = botIdentity.safeParse(identity).data;
  const user = member.safeParse(membership).data;
  const guildRoles = roles.safeParse(allRoles).data;
  const parent = parentChannel.safeParse(room).data;
  if (
    !self ||
    self.id !== clientId ||
    !user ||
    user.user.bot ||
    user.pending ||
    user.user.id !== subject.principalId ||
    !guildRoles ||
    parent?.id !== channelId
  )
    return false;
  if (threadId !== channelId) {
    const thread = publicThread.safeParse(destination).data;
    if (thread?.id !== threadId || thread.parent_id !== channelId) return false;
  }
  const required = history ? view | (1n << 16n) : view;
  if (history) {
    const bot = member.safeParse(botMember).data;
    if (
      bot?.user.id !== clientId ||
      !bot.user.bot ||
      !canView(bot, guildRoles, parent.permission_overwrites, required)
    )
      return false;
  }
  if (!canView(user, guildRoles, parent.permission_overwrites, required)) return false;
  if (organizer === "false") return !review || user.roles.includes(organizerRole);
  return (
    user.roles.includes(organizerRole) &&
    organizerAudience(parent.permission_overwrites, guildRoles, self.id, channelId)
  );
}

/** A final response can contain several kinds of evidence, even with no new tool calls. */
export async function recheckAudience(
  auth: Credentials,
  read: DiscordReader = discordRead,
): Promise<boolean> {
  const subject = coordinates.safeParse(auth).data;
  if (!subject || !capabilities(auth).length) return false;
  const result = await Result.tryPromise(() => currentAccess(subject, false, read));
  return Result.isOk(result) && result.value && !!capabilities(auth).length;
}

/** Re-read Discord on the execution step, including after a workflow retry or approval. */
export async function recheckCapability(
  auth: Credentials,
  name: Capability,
  read: DiscordReader = discordRead,
): Promise<boolean> {
  const subject = coordinates.safeParse(auth).data;
  if (!subject) return false;
  const review = name === "memory.review";
  /** A project review is a live role check. Never promote the underlying public session. */
  const eligible = () =>
    hasCapability(auth, name) ||
    (review &&
      subject.attributes.organizer === "false" &&
      publicProjectReview(subject.attributes.channelId) &&
      hasCapability(auth, "memory.propose"));
  if (!eligible()) return false;
  const history = review || name === "history.search" || name === "memory.propose";
  const result = await Result.tryPromise(() => currentAccess(subject, history, read, review));
  return Result.isOk(result) && result.value && eligible();
}

/** Keep credentials out of endpoints. Local fixtures use a loopback server. */
export function isConnectionUrl(value: string | undefined): value is string {
  const url = URL.parse(value ?? "");
  if (!url || url.username || url.password || url.search || url.hash) return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && url.hostname === "127.0.0.1" && !process.env.VERCEL)
  );
}
