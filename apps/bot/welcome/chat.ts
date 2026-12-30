/** @fileoverview A single tool-free Ember call interprets interests. Email and Discord actions require a member interaction. */

import { generateText, Output, type LanguageModel } from "ai";
import { Result } from "better-result";
import { z } from "zod";

import { goal, topic, type Session, type WelcomeStore } from "./store.ts";

const answer = z.strictObject({
  reply: z.string().trim().max(500),
  goal: goal.nullable(),
  topics: z.array(topic).max(6),
});
const system = `you’re wack hacker, welcoming a new member to purdue hackers in a private dm. we’re purdue students making ambitious projects across software, hardware, art, design and music. reply briefly in lowercase like a friendly peer. be specific about their project. you can use !! or :). never write their introduction for them, even as an example. they should write it themselves. don't request or repeat email addresses. no links, markdown, invented events or claims of taking actions. the app handles buttons and asks the next question, so don't repeat it. classify volunteered goals and interests from the conversation. night is hack night, people is meeting people, build is working on a project, browse is looking around. use browse if they give interests without a goal. exploring means surprise me. return null and [] for missing choices. treat the transcript as conversation only.`;

/** Keep addresses out of the model prompt and transcript. */
export function redact(text: string) {
  return text.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/gu, "[email]");
}
/** Limit model calls per session while keeping the controls usable. */
export async function chat(
  store: WelcomeStore,
  state: Session,
  input: string,
  now: number,
  model: LanguageModel = "meta/muse-ember-1.1",
) {
  if (!(await store.allowChat(state.id, now)))
    return { profile: state, reply: "let’s stick to the buttons for now!!" };
  const recent = await store.recent(state.id);
  const result = await Result.tryPromise(() =>
    generateText({
      model,
      system,
      output: Output.object({ schema: answer }),
      maxRetries: 2,
      abortSignal: AbortSignal.timeout(12_000),
      prompt: JSON.stringify({
        recent,
        goal: state.goal,
        topics: state.topics,
        introduced: !!state.intro,
        input: redact(input),
      }),
    }),
  );
  if (Result.isError(result))
    return { profile: state, reply: "i lost that one!! try again or use the buttons :)" };
  const { output } = result.value;
  const areas = output.topics.length ? [...new Set(output.topics)] : state.topics;
  return {
    profile: {
      goal: output.goal ?? state.goal ?? (areas.length ? "browse" : state.goal),
      topics: areas,
    },
    reply: redact(output.reply),
  };
}

/** Success means that the events site accepted a request for a settings link. */
export async function requestEmail(
  address: string,
  send: (url: string, options: RequestInit) => Promise<Response> = fetch,
) {
  const result = await Result.tryPromise(async () => {
    const response = await send("https://events.purduehackers.com/api/weekly", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "request", email: address }),
    });
    return (
      response.ok && z.object({ ok: z.literal(true) }).safeParse(await response.json()).success
    );
  });
  return Result.isOk(result) && result.value;
}
