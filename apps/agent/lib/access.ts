/** @fileoverview Eve authenticates the speaker. Discord owns current membership and visibility. */

import {
  discordRead,
  guildId,
  organizerAudience as audience,
  recheckMember,
  type DiscordReader,
} from "@wack/discord/members.ts";
import type { DynamicContext } from "eve/connections";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

import {
  capability,
  type Capability,
  type Audience,
  channelPolicy,
  discordId,
  effectiveCapabilities,
  organizerDestination,
  policySettings,
  permits,
  publicProjectReview,
} from "./policy.ts";
import type { Subject } from "./wire.ts";

export { discordRead, guildId, type DiscordReader };
export {
  botIdentity,
  organizerRole,
  parentChannel,
  projectServices,
  roles,
} from "@wack/discord/members.ts";

/** Use the application authenticated by Discord for both deployments. */
export function organizerAudience(
  entries: Parameters<typeof audience>[0],
  guildRoles: Parameters<typeof audience>[1],
  bot: string,
  parentId?: string,
) {
  return audience(entries, guildRoles, bot, parentId, process.env.DISCORD_BOT_CLIENT_ID);
}

const coordinates = z.object({
  authenticator: z.literal("discord"),
  principalType: z.literal("user"),
  principalId: discordId,
  attributes: z.object({
    guildId: z.literal(guildId),
    organizer: z.literal(["true", "false"]),
    staff: z.literal("true").optional(),
    channelId: discordId,
    threadId: discordId,
  }),
});
type Credentials = SessionAuthContext | null | undefined;
type Session = DynamicContext["session"]["auth"];

/** Only the gateway's authenticated delivery may set these attributes. */
export function discordAuth(
  subject: Pick<Subject, "owner" | "parent" | "thread" | "organizer" | "staff">,
): SessionAuthContext {
  return {
    authenticator: "discord",
    principalType: "user",
    principalId: subject.owner,
    attributes: {
      guildId,
      organizer: String(subject.organizer),
      ...(subject.staff && { staff: "true" }),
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
  const privateChannel = organizer === "true" && organizerDestination(channelId, settings);
  if (organizer === "true" && !privateChannel) return [];
  return effectiveCapabilities({
    principal: { kind: "member", userId: subject.principalId },
    organizer: privateChannel || subject.attributes.staff === "true",
    channel: channelPolicy(channelId, settings, privateChannel),
    audience: privateChannel ? "organizers" : "public",
    workflow: capability.options,
    provider: capability.options,
  });
}

/** Apply the same rule to a provider record and a Discord original. */
export function evidenceAllowed(
  auth: Credentials,
  action: "investigate" | "disclose",
  source: Audience,
) {
  const actor = coordinates.safeParse(auth).data;
  if (!actor) return false;
  const room = actor.attributes.organizer === "true";
  return permits(
    action,
    room || actor.attributes.staff === "true",
    room ? "organizers" : "public",
    source,
  );
}

/** A provider response may be more restricted than the question that led to it. */
export function canDisclose(auth: Credentials, source: Audience) {
  return (
    evidenceAllowed(auth, "disclose", source) &&
    hasCapability(auth, source === "public" ? "public.read" : "organization.read")
  );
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
    current.attributes.staff === initiator.attributes.staff &&
    hasCapability(initiator, name) &&
    hasCapability(current, name)
  );
}

function currentAccess(
  subject: z.output<typeof coordinates>,
  history: boolean,
  read: DiscordReader,
  review = false,
) {
  const { channelId, threadId, organizer } = subject.attributes;
  return recheckMember(
    {
      owner: subject.principalId,
      parent: channelId,
      thread: threadId,
      organizer: organizer === "true",
      history,
      review,
    },
    read,
    process.env.DISCORD_BOT_CLIENT_ID,
  );
}

/** A final response can contain several kinds of evidence, even with no new tool calls. */
export async function recheckAudience(
  auth: Credentials,
  read: DiscordReader = discordRead,
): Promise<boolean> {
  const subject = coordinates.safeParse(auth).data;
  if (!subject || !capabilities(auth).length) return false;
  return (await currentAccess(subject, false, read)) && !!capabilities(auth).length;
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
  return (
    (await currentAccess(subject, history, read, review || name === "organization.read")) &&
    eligible()
  );
}

/** Local development can also run services on loopback. */
export function isConnectionUrl(value: string | undefined): value is string {
  const url = URL.parse(value ?? "");
  if (!url || url.username || url.password || url.search || url.hash) return false;
  return (
    url.protocol === "https:" ||
    (!process.env.VERCEL && url.protocol === "http:" && url.hostname === "127.0.0.1")
  );
}
