/** @fileoverview Both sessions receive one event under the same Discord application ID. */

import assert from "node:assert/strict";

import { assign, initialTransition, setup, transition } from "xstate";

const initial = { gateway: 1, community: 1, calls: 0 };
const admission = setup({
  types: { context: initial },
  actions: {
    accepted: assign({ calls: 1 }),
    gateway: assign({ gateway: 2 }),
    community: assign({ community: 2 }),
  },
}).createMachine({
  id: "ownership",
  context: initial,
  initial: "open",
  on: {
    RestartGateway: { actions: "gateway" },
    RestartCommunity: { actions: "community" },
  },
  states: {
    open: {
      on: {
        Bot: { target: "bot", actions: "accepted" },
        Agent: { target: "agent", actions: "accepted" },
        Ignore: { target: "ignored" },
      },
    },
    bot: {},
    agent: {},
    ignored: {},
  },
});

export const coverage = ["agent", "agent", "bot", "ignored", "bot", "bot", "ignored"];
export const requiredSteps = [
  "RestartCommunity Agent RestartGateway",
  "RestartGateway Agent RestartCommunity",
  "RestartGateway Bot RestartCommunity",
  "RestartCommunity Bot RestartGateway",
  "Ignore",
];
export const witnesses = {
  "coupled-gateway": "RestartGateway",
  "coupled-community": "RestartCommunity",
  "agent-route": "Agent",
  "bot-route": "Bot",
  "agent-lease": "RestartGateway Agent",
  "bot-lease": "RestartCommunity Bot",
  "agent-replay": "Agent RestartGateway Agent",
  "bot-replay": "Bot RestartCommunity Bot",
};

type Event = "chat" | "review" | "command" | "autocomplete" | "button" | "ship" | "unknown";

function path(event: Event, ...steps: string[]) {
  let [current] = initialTransition(admission);
  const observe = () => ({ event, phase: current.value, ...current.context });
  const trace: { state: ReturnType<typeof observe>; action?: string }[] = [{ state: observe() }];
  for (const action of steps) {
    assert.ok(current.can({ type: action }));
    [current] = transition(admission, current, { type: action });
    trace.push({ state: observe(), action });
  }
  return trace;
}

/** Run the same handoffs against the real ledgers and the model. */
export function paths() {
  return [
    path("chat", "RestartCommunity", "Agent", "RestartGateway"),
    path("review", "RestartGateway", "Agent", "RestartCommunity"),
    path("command", "RestartGateway", "Bot", "RestartCommunity"),
    path("autocomplete", "RestartCommunity", "Ignore", "RestartGateway"),
    path("button", "Bot", "RestartGateway", "RestartCommunity"),
    path("ship", "RestartCommunity", "Bot", "RestartGateway"),
    path("unknown", "RestartCommunity", "RestartGateway", "Ignore"),
  ];
}
