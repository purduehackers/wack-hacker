/** @fileoverview Measure public participation without saving a guild message or a reply author's identity. */

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import type { Milestone } from "@repo/shared/welcome";
import { ChannelType, MessageType, type Message } from "discord.js";
import { z } from "zod";

import { TIME_ZONE } from "../utils/dates.ts";
import { cohortFor, readSession, registrationFor, WEEK_MS, type WelcomeDeps } from "./sessions.ts";
import type { SocialUpdate } from "./turn.ts";

const localDate = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE });
const firstDay = z.string();

/** Each milestone counts once, even if a member posts several times on the same day. */
export async function participate(deps: WelcomeDeps, user: string, at: number, reply: boolean) {
  const state = await cohortFor(deps.redis, user);
  if (!state || at < state.joined || at >= state.joined + WEEK_MS * 2) return;
  const { session } = state;
  if (at >= state.joined + WEEK_MS) {
    if (!reply) await countOnce(deps, session, "week_two_post");
    return;
  }
  const day = localDate.format(at);
  const key = `welcome:first:${session}`;
  const initial = firstDay.safeParse(await deps.redis.get(key)).data;
  let milestone: Milestone;
  if (reply) {
    if (!initial) return;
    milestone = "received_reply";
  } else if (!initial) {
    await deps.redis.set(key, day, { nx: true, ex: 604_800 });
    milestone = "posted";
  } else {
    if (initial === day) return;
    milestone = "returned";
  }
  await countOnce(deps, session, milestone);
}

async function countOnce(deps: WelcomeDeps, session: string, milestone: Milestone) {
  if (
    (await deps.redis.set(`welcome:counted:${session}:${milestone}`, "1", {
      nx: true,
      ex: 604_800,
    })) === "OK"
  )
    await deps.agent.record({ kind: "record", session, milestones: [milestone] });
}

const introOwner = z.object({ user: z.string(), session: z.uuid(), root: z.string() });

interface IntroPost {
  id: string;
  user: string;
  at: number;
  thread?: string | undefined;
  replyTo?: string | undefined;
}

/** Track outbound questions and explicit answers, even in an older project thread. */
export async function peerActivity(deps: WelcomeDeps, post: IntroPost) {
  const target = post.thread ?? post.replyTo;
  if (!target) return;
  const visitor = await readSession(deps.redis, post.user);
  if (visitor?.suggestedPost === target && post.at >= visitor.joined) {
    await deps.redis.set(
      `welcome:contact:${post.id}`,
      { user: post.user, session: visitor.session, root: target },
      { ex: 604_800 },
    );
    await countOnce(deps, visitor.session, "peer_contacted");
  }
  if (!post.replyTo) return;
  const contact = introOwner.safeParse(
    await deps.redis.get(`welcome:contact:${post.replyTo}`),
  ).data;
  if (!contact || contact.user === post.user) return;
  const member = await registrationFor(deps.redis, contact.user);
  if (member?.session === contact.session && post.at >= member.joined)
    await countOnce(deps, contact.session, "peer_replied");
}

/** Discord uses the original introduction's message ID as the public thread ID. */
export async function introductionActivity(
  deps: WelcomeDeps,
  post: IntroPost,
  update?: (event: SocialUpdate) => void,
) {
  const target = post.thread ?? post.replyTo;
  const key = `welcome:intro:${post.id}`;
  if (!target) {
    const registration = await registrationFor(deps.redis, post.user);
    if (!registration || post.at < registration.joined) return;
    const { session } = registration;
    await deps.redis.set(key, { user: post.user, session, root: post.id }, { ex: 604_800 });
    await countOnce(deps, session, "introduced");
    update?.({ user: post.user, session, social: { kind: "introduced" } });
    return;
  }
  await peerActivity(deps, post);
  const owner = introOwner.safeParse(await deps.redis.get(`welcome:intro:${target}`)).data;
  if (!owner) return;
  const active = await registrationFor(deps.redis, owner.user);
  if (active?.session !== owner.session || post.at < active.joined) return;
  // Also follow inline replies to replies, even when nobody creates a thread.
  if (!post.thread) await deps.redis.set(key, owner, { ex: 604_800 });
  const responded = `welcome:responded:${owner.root}`;
  if (post.user !== owner.user) {
    await deps.redis.set(responded, "yes", { ex: 604_800 });
    await countOnce(deps, owner.session, "intro_reply");
    await countOnce(deps, owner.session, "received_reply");
    update?.({
      user: owner.user,
      session: owner.session,
      social: {
        kind: "reply",
        channel: post.thread ?? DISCORD_IDS.channels.INTRODUCTIONS,
        message: post.id,
      },
    });
  } else if ((await deps.redis.get(responded)) === "yes") {
    await countOnce(deps, owner.session, "intro_conversation");
    update?.({ user: owner.user, session: owner.session, social: { kind: "connected" } });
  }
}

/** Only members in their first two weeks can have a cohort. Unknown join times still check Redis. */
export function maybeCohort(joined: number | null | undefined, at: number) {
  return !joined || at - joined < WEEK_MS * 2;
}

/** Ignore bot, private and system traffic when measuring a new member's first week. */
export async function welcomeActivity(
  deps: WelcomeDeps,
  message: Message,
  update: (event: SocialUpdate) => void,
) {
  if (
    !message.inGuild() ||
    message.guildId !== DISCORD_GUILD_ID ||
    message.author.bot ||
    message.webhookId ||
    message.system
  )
    return;
  if (message.channel.type === ChannelType.PrivateThread) return;
  const thread = message.channel.isThread() ? message.channel : undefined;
  const parent = thread ? thread.parent : message.channel;
  if (!parent?.permissionsFor(message.guild.roles.everyone)?.has("ViewChannel")) return;
  if (
    (parent.id === DISCORD_IDS.channels.INTRODUCTIONS || parent.id === DISCORD_IDS.channels.SHIP) &&
    (message.type === MessageType.Default || message.type === MessageType.Reply)
  ) {
    const post = {
      id: message.id,
      user: message.author.id,
      at: message.createdTimestamp,
      thread: thread?.id,
      replyTo: message.reference?.messageId,
    };
    if (parent.id === DISCORD_IDS.channels.SHIP) await peerActivity(deps, post);
    else await introductionActivity(deps, post, update);
  }
  const at = message.createdTimestamp;
  if (maybeCohort(message.member?.joinedTimestamp, at))
    await participate(deps, message.author.id, at, false);
  const target = message.mentions.repliedUser;
  if (
    target &&
    !target.bot &&
    target.id !== message.author.id &&
    maybeCohort(message.guild.members.cache.get(target.id)?.joinedTimestamp, at)
  )
    await participate(deps, target.id, at, true);
}
