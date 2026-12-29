/** @fileoverview A delivery stays recoverable until Discord acknowledges it or recovery must stop. */
import { and, assign, setup } from "xstate";

import type { Progress } from "../../shared/progress.ts";

type Coordinates = {
  session?: string | undefined;
  turn?: string | undefined;
  progress?: Progress | undefined;
};
const context: Coordinates = {};
const event: Coordinates & { type: string } = { type: "prepare" };

/** Model the immutable turn and monotone progress before the final Discord send. */
export const work = setup({
  types: { context, events: event },
  guards: {
    current: ({ context, event }) =>
      (!context.session || event.session === context.session) &&
      (!context.turn || event.turn === context.turn),
    fresh: ({ context, event }) =>
      !event.progress || event.progress.revision >= (context.progress?.revision ?? 0),
  },
  actions: {
    project: assign({
      session: ({ event }) => event.session,
      turn: ({ event }) => event.turn,
      progress: ({ context, event }) => event.progress ?? context.progress,
    }),
    lost: assign({
      progress: ({ context }) =>
        context.progress && { ...context.progress, phase: "lost" as const, blocked: false },
    }),
  },
}).createMachine({
  id: "work",
  context,
  initial: "received",
  states: {
    received: { on: { prepare: "ready", inline: "paint", retire: "retired" } },
    ready: {
      on: {
        pending: { target: "running", actions: "project" },
        answer: { target: "paint", actions: "project" },
        lost: "paint",
        retire: "retired",
      },
    },
    running: {
      on: {
        pending: { target: "running", guard: and(["current", "fresh"]), actions: "project" },
        answer: { target: "paint", guard: "fresh", actions: "project" },
        lost: { target: "paint", actions: "lost" },
        retire: "retired",
      },
    },
    paint: {
      on: {
        retry: "paint",
        acknowledge: "delivered",
        timeout: "uncertain",
        retire: "retired",
      },
    },
    delivered: { type: "final" },
    retired: { type: "final" },
    uncertain: { type: "final" },
  },
});
