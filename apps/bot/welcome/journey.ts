/** @fileoverview Deliver the first card once. Bind every later component to its member, session and revision. */

import { Result } from "better-result";
import { RESTJSONErrorCodes } from "discord-api-types/v10";
import { DiscordAPIError } from "discord.js";
import { z } from "zod";

import { card, opening } from "./cards.ts";
import { chat, redact, requestEmail } from "./chat.ts";
import type { ReadPosts } from "./discovery.ts";
import { goal, topic, week, type Session, type WelcomeStore } from "./store.ts";

export interface Journey {
  store: WelcomeStore;
  read: ReadPosts;
  renew: () => Promise<boolean>;
}
type Button = { key: string; values?: string[]; email?: string };
export type Answer = Button | { text: string };
export type Delivery = Awaited<ReturnType<typeof card>> | { content: string };
const limited =
  "you can also [choose event emails here](https://events.purduehackers.com/notifications) :)";
const stale = "that’s an older card!! use the latest message or just chat with me :)";

/** Only a recorded first join may leave screening. Replays cannot create a second greeting. */
export async function greet(
  journey: Journey,
  user: string,
  joined: number,
  now: number,
  send: (message: ReturnType<typeof opening>, nonce: string) => Promise<unknown>,
) {
  const { store, renew } = journey;
  const state = await store.claim(user, joined, now);
  if (!state) return;
  if (!(await renew())) {
    await store.settle(state.id, "failed", now);
    return;
  }
  const first = opening(state);
  const nonce = state.id.slice(0, 24);
  const result = await Result.tryPromise(() => send(first, nonce));
  if (Result.isError(result)) {
    const cause = result.error.cause;
    const blocked =
      cause instanceof DiscordAPIError &&
      (cause.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser ||
        cause.code === RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds);
    await store.settle(state.id, blocked ? "blocked" : "failed", now);
    return;
  }
  await store.settle(state.id, "active", now);
  await store.record(state, state.id, "joined", first.content, now);
}

/** The offer survives a public introduction, but the original form cannot send twice. */
export function accepts(state: Session, key: string) {
  const [prefix, id, revision, action, extra] = key.split(":");
  if (prefix !== "welcome" || id !== state.id || !action || extra !== undefined) return false;
  if (action === "email")
    return (
      state.email_offer !== null && !state.email_requested && String(state.email_offer) === revision
    );
  if (String(state.revision) !== revision || state.intro) return false;
  if (action === "skip") return !!state.project && !state.email_requested && !state.skipped;
  if (action === "topics") return !!state.goal && !state.topics.length;
  return !state.goal && goal.safeParse(action).success;
}

async function choose(
  journey: Journey,
  state: Session,
  input: Button,
  now: number,
  email: typeof requestEmail,
) {
  const name = input.key.split(":").at(-1);
  const selected = goal.safeParse(name).data;
  if (selected)
    return { profile: { goal: selected, topics: state.topics }, input: selected, reply: "" };
  if (name === "topics") {
    const areas = z.array(topic).min(1).max(6).safeParse(input.values).data;
    if (!areas) return { profile: state, input: "invalid", reply: "pick at least one interest!!" };
    return { profile: { goal: state.goal, topics: areas }, input: areas.join(", "), reply: "" };
  }
  if (name === "skip") return { profile: state, input: "skip", reply: "" };
  const address = z.email().max(254).safeParse(input.email?.trim());
  if (!address.success)
    return { profile: state, input: "invalid", reply: "check that address and try again!!" };
  const { store, renew } = journey;
  if (!(await renew()) || !(await store.allowEmail(state.id, state.email_offer ?? -1, now)))
    return {
      profile: state,
      input: "limited",
      reply: "i can’t send another link right now!! " + limited,
    };
  if (!(await email(address.data)))
    return { profile: state, input: "failed", reply: "i couldn’t confirm the link. " + limited };
  return {
    profile: state,
    input: "requested",
    reply:
      "check your inbox!! open the link, turn on weekly recommendations, choose what you like and save :)",
  };
}

/** A free-text answer never submits an email or approves a stored action. */
export async function answer(
  journey: Journey,
  turn: {
    state: Session;
    event: string;
    input: Answer;
    now: number;
    send: (message: Delivery) => Promise<unknown>;
  },
  email = requestEmail,
  interpret = chat,
) {
  const { state, event, input, now, send } = turn;
  const { store, read, renew } = journey;
  if (state.phase !== "active" || now >= state.joined + week || !(await renew())) return;
  if ("key" in input && !accepts(state, input.key)) {
    await send({ content: stale });
    return;
  }
  const decision =
    "text" in input
      ? { ...(await interpret(store, state, input.text, now)), input: redact(input.text) }
      : await choose(journey, state, input, now, email);
  if (!(await renew())) return;
  const action = "text" in input ? "chat" : decision.input;
  const updated = await store.advance(state, decision.profile, action, now);
  if (!updated) return;
  const reply = await card(updated, read, now, decision.reply, !state.project);
  if (!(await renew())) return;
  const latest = await store.find(state.member);
  if (latest?.phase !== "active" || latest.id !== state.id || latest.revision !== updated.revision)
    return;
  await send(reply);
  await store.record(updated, event, decision.input, reply.content, now);
}
