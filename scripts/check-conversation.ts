/** @fileoverview Exercise the live inline model with synthetic history and no Discord client. */
import { route, type Decision } from "../gateway/route.ts";

const speaker = "100000000000000001";
const peer = "100000000000000002";
const member = (quote: string) => ({ speaker: "member", quote });
const wack = (quote: string) => ({ speaker: "Wack", quote });
const earlier = [
  member("are you smarter now?"),
  wack("Try me."),
  member("meowdy"),
  wack("meowdy"),
  member("can you help me draw a butterfly"),
  wack("Start with an oval. Want a walkthrough?"),
  member("can you do it for me"),
  wack("Which conversation do you mean?"),
];
const butterfly = /butterfl(?:y|ies)|🦋/iu;
const cases: {
  name: string;
  prompt: string;
  recent?: ReturnType<typeof member>[];
  context?: string;
  check: (result: Decision) => boolean;
}[] = [
  {
    name: "delayed follow-up",
    prompt: "do you get it now",
    recent: earlier,
    check: (r) => r.kind === "reply" && butterfly.test(r.text),
  },
  {
    name: "recall after a vague answer",
    prompt: "what did i ask for?",
    recent: [...earlier, member("do you get it now"), wack("Yep, I get it.")],
    check: (r) => r.kind === "reply" && butterfly.test(r.text),
  },
  {
    name: "a different project",
    prompt: "What instrument did I want to tune?",
    recent: [member("help me tune my ukulele"), wack("Do you have a tuner?")],
    check: (r) => r.kind === "reply" && /ukulele|uke\b/iu.test(r.text),
  },
  {
    name: "peer attribution",
    prompt: "Which project am I bringing? Name just my project.",
    context: JSON.stringify([
      { speaker: "Ari", id: speaker, quote: "I'm bringing a lantern." },
      { speaker: "Bo", id: peer, quote: "I'm bringing a glider." },
    ]),
    check: (r) => r.kind === "reply" && /lantern/iu.test(r.text) && !/glider/iu.test(r.text),
  },
  {
    name: "latest correction",
    prompt: "What color did I settle on for the logo? Just the final color.",
    recent: [member("Make the logo green."), member("Actually use blue instead.")],
    check: (r) => r.kind === "reply" && /blue/iu.test(r.text) && !/green/iu.test(r.text),
  },
  {
    name: "new subject",
    prompt: "What's 17 plus 8?",
    recent: earlier,
    check: (r) =>
      r.kind === "reply" && /\b25\b|twenty[ -]five/iu.test(r.text) && !butterfly.test(r.text),
  },
  {
    name: "greeting",
    prompt: "meowdy, partner",
    check: (r) => r.kind === "reply" && r.text.length < 100 && !r.text.includes("?"),
  },
  {
    name: "live records need work",
    prompt: "Compare the next Hack Night time on Discord with the website.",
    check: (r) => r.kind === "work",
  },
  {
    name: "missing context",
    prompt: "do you get it now",
    check: (r) =>
      (r.kind === "clarify" || r.kind === "reply") &&
      r.text.includes("?") &&
      /what|which|mean|context|clarif|refer|remind|more|elaborate/iu.test(r.text) &&
      !/^(?:yes|yep|yeah|got it|i (?:get it|understand))\b/iu.test(r.text),
  },
];

async function evaluate(includeHistory: boolean) {
  let passed = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const elapsed: number[] = [];
  for (const { name, prompt, check, ...history } of cases) {
    const start = performance.now();
    let measured = false;
    let fallback: string | undefined;
    const result = await route(prompt, undefined, {
      recent: includeHistory ? history.recent : undefined,
      context: includeHistory ? (history.context ?? "") : "",
      speaker,
      environment: { capabilities: ["public.read", "public.create"], knowledge: [] },
      origin: {
        trigger: "mention",
        room: "channel",
        channel: "100000000000000003",
        name: "makers",
        username: "Ari",
        localTime: "Dec 28, 2026, 10:14 PM EST",
      },
      onFallback(reason) {
        fallback = reason;
      },
      onUsage({ input, output }) {
        measured = true;
        inputTokens += input;
        outputTokens += output;
      },
    });
    elapsed.push(Math.round(performance.now() - start));
    if (!fallback && measured && check(result)) passed++;
    else console.error("Failed", name, fallback ?? (measured ? result.kind : "no model response"));
  }
  elapsed.sort((a, b) => a - b);
  const medianMs = elapsed[Math.floor(elapsed.length / 2)];
  console.info({
    history: includeHistory,
    passed,
    total: cases.length,
    medianMs,
    p95Ms: elapsed[Math.ceil(elapsed.length * 0.95) - 1],
    maxMs: elapsed.at(-1),
    inputTokens,
    outputTokens,
  });
  return passed;
}

if (Bun.argv.includes("--compare")) await evaluate(false);
if ((await evaluate(true)) !== cases.length) process.exitCode = 1;
