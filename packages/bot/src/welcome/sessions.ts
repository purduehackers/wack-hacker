/** @fileoverview Redis binds an anonymous funnel session to a single welcome DM for one week. */

import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { discordSnowflake } from "@repo/shared/formats";
import type { RedisClient } from "@repo/shared/redis";
import { choices, type Milestone } from "@repo/shared/welcome";
import { Result } from "better-result";
import {
  DiscordAPIError,
  GuildMemberFlags,
  RESTJSONErrorCodes,
  type GuildMember,
  type MessageCreateOptions,
} from "discord.js";
import { z } from "zod";

import type { WelcomeAgent } from "./agent.ts";
import { initialChoices, welcomeCard } from "./cards.ts";

interface WelcomeMember {
  guild: { id: string };
  id: string;
  user: { bot: boolean };
  joinedTimestamp: number | null;
  pending: boolean;
  flags: Pick<GuildMember["flags"], "has">;
  send: (options: MessageCreateOptions) => Promise<{ id: string; channelId: string }>;
}

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const social = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("introduced") }),
  z.strictObject({
    kind: z.literal("reply"),
    channel: discordSnowflake,
    message: discordSnowflake,
  }),
  z.strictObject({ kind: z.literal("connected") }),
]);
export type Social = z.output<typeof social>;

const active = z.strictObject({
  session: z.uuid(),
  channel: discordSnowflake,
  message: discordSnowflake,
  joined: z.int(),
  choices,
  email: z.enum(["requested", "skipped", "later"]).optional(),
  openOffer: discordSnowflake.optional(),
  social: social.optional(),
  suggestedPost: discordSnowflake.optional(),
});

export type WelcomeSession = z.output<typeof active>;
export interface WelcomeDeps {
  redis: Pick<RedisClient, "get" | "set" | "del" | "sismember" | "incrby" | "expire">;
  agent: WelcomeAgent;
  requestEmail: (email: string) => Promise<boolean>;
  scheduleReminder?: (user: string, session: string) => Promise<void>;
}

/** Count an action across overlapping gateways. The first increment starts the window. */
export async function countUp(redis: WelcomeDeps["redis"], key: string, seconds: number) {
  const count = await redis.incrby(key, 1);
  if (count === 1) await redis.expire(key, seconds);
  return count;
}

function sessionKey(user: string) {
  return `welcome:active:${user}`;
}

function joinKey(user: string) {
  return `welcome:join:${user}`;
}

/** Never extend the welcome window when the member replies. */
export async function saveSession(
  redis: WelcomeDeps["redis"],
  user: string,
  state: WelcomeSession,
) {
  const remaining = state.joined + WEEK_MS - Date.now();
  if (remaining > 0) await redis.set(sessionKey(user), state, { px: remaining });
}

/** Ignore normal DMs from members who are outside the welcome window. */
export async function readSession(redis: WelcomeDeps["redis"], user: string) {
  const data = await redis.get(sessionKey(user));
  return active.safeParse(data).data;
}

/** End the chat without erasing earlier milestones. */
export async function endSession(deps: WelcomeDeps, user: string) {
  const state = await readSession(deps.redis, user);
  if (!state) return;
  await deps.redis.del(sessionKey(user));
  await deps.agent.record({ kind: "record", session: state.session, milestones: ["stopped"] });
  await deps.agent.forget(state.session);
}

/** A pending join must never trigger a DM after the member has left. */
export async function leaveServer(deps: WelcomeDeps, user: string) {
  await deps.redis.del(joinKey(user));
  await endSession(deps, user);
}

/** Registration happens on join, before the member completes onboarding or screening. */
export async function registerJoin(deps: WelcomeDeps, member: WelcomeMember) {
  const joined = member.joinedTimestamp;
  if (
    member.guild.id !== DISCORD_GUILD_ID ||
    member.user.bot ||
    !joined ||
    member.flags.has(GuildMemberFlags.DidRejoin)
  )
    return;
  const remaining = joined + WEEK_MS - Date.now();
  if (remaining <= 0) return;
  const session = crypto.randomUUID();
  const claimed = await deps.redis.set(
    joinKey(member.id),
    { session, joined },
    { nx: true, px: remaining + WEEK_MS },
  );
  if (claimed === "OK")
    await deps.agent.record({ kind: "record", session, milestones: ["joined"] });
  await sendWelcome(deps, member);
}

function deliveryError(cause: unknown): Milestone {
  if (
    cause instanceof DiscordAPIError &&
    (cause.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser ||
      cause.code === RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds)
  )
    return "blocked";
  return "failed";
}

const registered = active.pick({ session: true, joined: true }).nullish();
const firstWeek = registered.refine((member) => member && Date.now() < member.joined + WEEK_MS);

/** Only the return-post counter needs the second week of cohort membership. */
export async function cohortFor(redis: WelcomeDeps["redis"], user: string) {
  const row = await redis.get(joinKey(user));
  return registered.safeParse(row).data;
}

/** The cohort may persist for a second week. Never deliver or track introductions then. */
export async function registrationFor(redis: WelcomeDeps["redis"], user: string) {
  return firstWeek.safeParse(await redis.get(joinKey(user))).data;
}

/** One sender wins across gateway replays and overlapping bot deployments. */
export async function sendWelcome(deps: WelcomeDeps, member: WelcomeMember) {
  if (member.guild.id !== DISCORD_GUILD_ID || member.user.bot || member.pending) return;
  const registration = await registrationFor(deps.redis, member.id);
  if (!registration || registration.joined !== member.joinedTimestamp) return;
  const { session, joined } = registration;
  const claim = `welcome:sent:${session}`;
  if ((await deps.redis.set(claim, "1", { nx: true, px: WEEK_MS })) !== "OK") return;
  const card = welcomeCard(initialChoices);
  const delivery = await Result.tryPromise(() =>
    member.send({
      ...card,
      nonce: session.slice(0, 24),
      enforceNonce: true,
    }),
  );
  if (Result.isError(delivery)) {
    const outcome = deliveryError(delivery.error.cause);
    // A later member update or gateway replay can retry an unexpected failure.
    if (outcome === "failed") await deps.redis.del(claim);
    await deps.agent.record({ kind: "record", session, milestones: ["screened", outcome] });
    return;
  }
  await saveSession(deps.redis, member.id, {
    session,
    joined,
    message: delivery.value.id,
    channel: delivery.value.channelId,
    choices: initialChoices,
  });
  await deps.agent.record({
    kind: "record",
    session,
    milestones: ["screened", "sent"],
    turn: {
      id: crypto.randomUUID(),
      via: "welcome",
      input: "",
      output: card.content,
      choices: initialChoices,
    },
  });
}
