/** @fileoverview A button and a typed answer both advance the same conversation. */

import type { Transient } from "@repo/shared/errors";
import type { Choices, Milestone, WelcomeRecord } from "@repo/shared/welcome";
import { panic, Result } from "better-result";
import { escapeMarkdown } from "discord.js";

import {
  acceptsEmail,
  choose,
  nextStep,
  normalizeFields,
  welcomeCard,
  type Step,
  type Suggestion,
} from "./cards.ts";
import { submitEmail } from "./email.ts";
import {
  countUp,
  endSession,
  readSession,
  saveSession,
  type WelcomeDeps,
  type WelcomeSession,
  type Social,
} from "./sessions.ts";

type Input =
  | { via: "chat"; text: string }
  | { via: "form"; email: string; message: string }
  | { via: "button" | "select"; key: string; values: string[]; message: string };

export interface WelcomeTurn {
  user: string;
  channel: string;
  id: string;
  input: Input;
  recommend: (profile: Choices, step: Step) => Promise<Suggestion>;
  deliver: (card: ReturnType<typeof welcomeCard>, previous: string) => Promise<string>;
  finish?: (previous: string) => Promise<void>;
  /** Tell the member to try again when the turn could not complete. */
  fail?: () => Promise<void>;
}

/** Each free-text answer costs a model call, so the buttons take over after this many. */
export const CHAT_LIMIT = 30;

interface Answer {
  choices: Choices;
  reply: string;
  text: string;
  milestone?: Milestone;
}

function declines(input: Input) {
  return input.via === "button"
    ? input.key === "skip"
    : input.via === "chat" &&
        /^(?:no(?:,? thanks?)?|nah|skip(?: for now)?|not (?:now|right now)|no emails?(?: please)?)[.! ]*$/iu.test(
          input.text.trim(),
        );
}

async function interpret(deps: WelcomeDeps, state: WelcomeSession, input: Input): Promise<Answer> {
  if (input.via === "form")
    return { choices: state.choices, ...(await submitEmail(deps, state, input.email)) };
  if (
    (nextStep(state.choices, state) === "email" ||
      (input.via === "button" && state.email === "later")) &&
    declines(input)
  )
    return {
      choices: state.choices,
      reply: "",
      text: input.via === "chat" ? input.text : "skip",
      milestone: "email_skipped",
    };
  if (input.via !== "chat") {
    const choices = choose(state.choices, input.key, input.values);
    return { choices, reply: "", text: input.values.join(", ") || input.key };
  }
  if ((await countUp(deps.redis, `welcome:chats:${state.session}`, 604_800)) > CHAT_LIMIT)
    return {
      choices: state.choices,
      reply: "i’ve chatted a lot this week!! use the buttons below to keep going :)",
      text: input.text,
    };
  const answer = await deps.agent.answer({
    kind: "chat",
    session: state.session,
    choices: state.choices,
    text: input.text,
  });
  const profile = {
    goal: answer.choices.goal === "unknown" ? state.choices.goal : answer.choices.goal,
    interests: answer.choices.interests.length
      ? normalizeFields(answer.choices.interests)
      : state.choices.interests,
    stage: answer.choices.stage === "unknown" ? state.choices.stage : answer.choices.stage,
  };
  const reply = escapeMarkdown(
    answer.reply
      .replace(/https?:\/\/\S+|<[@#][^>]*>/giu, "")
      .trim()
      .toLowerCase(),
  );
  return { choices: profile, reply, text: input.text };
}

function emailDecision(answer: Answer, state: WelcomeSession) {
  if (answer.milestone === "email_requested") return "requested";
  if (answer.milestone === "email_skipped") return "skipped";
  return state.email;
}

function delivered(step: Step, suggestion?: Suggestion): Milestone[] {
  if (step === "email" && suggestion?.text) return ["personalized", "recommended", "email_offered"];
  if (step === "intro") return ["intro_invited"];
  if (step === "introduced" && suggestion?.peer)
    return suggestion.peer.project ? ["peer_suggested", "project_discussion"] : ["peer_suggested"];
  return [];
}

function acceptsInput(state: WelcomeSession, input: Input) {
  if (input.via === "chat") return true;
  if (input.via === "form" || (input.via === "button" && input.key === "skip"))
    return acceptsEmail(state, input.message);
  return input.message === state.message;
}

/** Check the active card and any outstanding email form, once per Discord event. */
export async function welcomeTurn(deps: WelcomeDeps, turn: WelcomeTurn) {
  const state = await readSession(deps.redis, turn.user);
  if (!state || state.channel !== turn.channel || !acceptsInput(state, turn.input)) return;
  const claim = `welcome:event:${turn.id}`;
  if ((await deps.redis.set(claim, "1", { nx: true, ex: 604_800 })) !== "OK") return;
  const outcome = await Result.tryPromise(() => completeTurn(deps, turn, state));
  if (Result.isOk(outcome)) return;
  // A replay of the same event may retry. The member sees a prompt instead of silence.
  await deps.redis.del(claim);
  await Result.tryPromise(async () => turn.fail?.());
  panic("welcome turn failed", outcome.error);
}

async function completeTurn(deps: WelcomeDeps, turn: WelcomeTurn, state: WelcomeSession) {
  const { input } = turn;
  const before = nextStep(state.choices, state);
  if (input.via === "chat" && /^(?:stop|unsubscribe)[.!]?$/iu.test(input.text.trim())) {
    await endSession(deps, turn.user);
    await turn.finish?.(state.message);
    return;
  }
  const answer = await interpret(deps, state, input);
  if (
    (input.via === "button" || input.via === "select") &&
    !answer.milestone &&
    answer.choices === state.choices
  )
    return;
  const updated = { ...state, choices: answer.choices, email: emailDecision(answer, state) };
  const step = nextStep(updated.choices, updated);
  const refresh =
    step !== before ||
    step === "introduced" ||
    step === "connected" ||
    (input.via === "chat" && step === "email");
  const suggestion = refresh ? await turn.recommend(updated.choices, step) : undefined;
  const card = welcomeCard(updated.choices, { ...updated, suggestion, reply: answer.reply });
  const current = await readSession(deps.redis, turn.user);
  if (current?.session !== state.session || current.message !== state.message) return;
  const message = await turn.deliver(card, state.message);
  await saveSession(deps.redis, turn.user, {
    ...updated,
    message,
    openOffer: updated.email === "later" ? updated.openOffer : undefined,
    suggestedPost: suggestion?.peer?.id ?? updated.suggestedPost,
  });
  const record: WelcomeRecord = {
    kind: "record",
    session: state.session,
    milestones: ["answered", ...delivered(step, suggestion)],
    turn: {
      id: crypto.randomUUID(),
      via: input.via,
      input: answer.text,
      output: card.content,
      choices: answer.choices,
    },
  };
  if (answer.milestone) record.milestones.push(answer.milestone);
  await deps.agent.record(record);
  if (!updated.social && (step === "email" || step === "intro"))
    await deps.scheduleReminder?.(turn.user, state.session);
}

export interface SocialUpdate {
  user: string;
  session: string;
  social: Social;
}

const order = { introduced: 1, reply: 2, connected: 3 };

/** Send one follow-up for a matched introduction. Keep later transitions in the same DM. */
export async function advanceConversation(
  deps: WelcomeDeps,
  event: SocialUpdate,
  recommend: WelcomeTurn["recommend"],
  deliver: (
    state: WelcomeSession,
    card: ReturnType<typeof welcomeCard>,
    mode: "followUp" | "edit" | "reminder",
  ) => Promise<Result<string, Transient>>,
) {
  const state = await readSession(deps.redis, event.user);
  if (
    !state ||
    state.session !== event.session ||
    (state.social && order[state.social.kind] >= order[event.social.kind])
  )
    return;
  const updated = { ...state, social: event.social };
  if (nextStep(state.choices, state) === "email") {
    updated.email = "later";
    updated.openOffer = state.message;
  }
  await saveSession(deps.redis, event.user, updated);
  const step = nextStep(state.choices, updated);
  if (step !== event.social.kind) return;
  const suggestion = await recommend(state.choices, step);
  const card = welcomeCard(state.choices, { ...updated, suggestion });
  const current = await readSession(deps.redis, event.user);
  if (
    current?.session !== state.session ||
    current.message !== state.message ||
    current.social?.kind !== step
  )
    return;
  const outcome = await deliver(state, card, suggestion.peer ? "followUp" : "edit");
  if (Result.isError(outcome)) return;
  const message = outcome.value;
  if (suggestion.peer)
    await saveSession(deps.redis, event.user, {
      ...updated,
      message,
      suggestedPost: suggestion.peer.id,
    });
  await deps.agent.record({
    kind: "record",
    session: state.session,
    milestones: delivered(step, suggestion),
    turn: {
      id: crypto.randomUUID(),
      via: "activity",
      input: step,
      output: card.content,
      choices: state.choices,
    },
  });
}
