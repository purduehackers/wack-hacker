/** @fileoverview Eve authenticates the speaker. Discord owns current membership and visibility. */

import { DISCORD_IDS } from "@wack/discord/constants.ts";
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
  decide,
  capability,
  type Capability,
  type Audience,
  channelPolicy,
  discordId,
  effectiveCapabilities,
  participates,
  policySettings,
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
  if (!participates(channelId, settings)) return [];
  const team = organizer === "true";
  return effectiveCapabilities({
    principal: { kind: "member", userId: subject.principalId },
    organizer: team,
    channel: channelPolicy(channelId, settings, team),
    audience: team ? "organizers" : "public",
    workflow: capability.options,
    provider: capability.options,
  });
}

/** The same evidence is available for investigation and for the reply. */
export function canDisclose(auth: Credentials, source: Audience) {
  return hasCapability(auth, source === "public" ? "public.read" : "organization.read");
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
      organizer: false,
      history,
      review: review || organizer === "true" || subject.attributes.staff === "true",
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
  const eligible = () => hasCapability(auth, name);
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

const identity = z.object({
  user: z.object({ id: discordId, bot: z.literal(false).optional() }),
  roles: z.array(discordId),
});
/** Refresh administrator status independently for each participant in an access change. */
export async function adminAllowed(actor: string, read: DiscordReader = discordRead) {
  if (!discordId.safeParse(actor).success) return false;
  const member = identity.safeParse(await read("/guilds/" + guildId + "/members/" + actor)).data;
  return (
    decide(
      member?.roles.includes(DISCORD_IDS.roles.ADMIN) ? "admin" : "member",
      "admin",
      "allow",
      member?.user.id === actor,
    ) === "allow"
  );
}
