/** @fileoverview One Discord context projection. Authority comes from the caller, never from quotes. */

import { guildId } from "./access.ts";
import type { MemoryHit } from "./memory.ts";
import type { Capability } from "./policy.ts";
import type { Progress } from "./progress.ts";
import type { Corrections, Origin } from "./wire.ts";

interface CurrentWork {
  objective: string;
  phase: string;
  pendingApproval?: boolean;
  corrections?: Corrections;
  changeState?: Progress["changeState"];
  completed?: Progress["milestones"][number]["activity"][];
  artifacts?: Progress["artifacts"];
}

export interface Conversation {
  speaker?: string;
  origin?: Origin;
  destination?: { parent: string; thread: string };
  environment?: { capabilities: Capability[]; knowledge?: MemoryHit[]; work?: CurrentWork };
  context?: string;
}

/** Only provider-confirmed milestones and staged artifacts describe work. */
export function currentWork(objective: string, progress?: Progress, corrections?: Corrections) {
  const phase = progress?.phase ?? (progress?.blocked ? "waiting-for-input" : "running");
  const completed =
    progress?.milestones
      .filter((item) => item.state === "confirmed")
      .map((item) => item.activity) ?? [];
  return {
    work: {
      objective,
      phase,
      pendingApproval: phase === "waiting-for-approval",
      ...(corrections?.length && {
        corrections,
        changeState:
          corrections.at(-1)?.revision === progress?.changes
            ? progress?.changeState
            : ("recorded" as const),
      }),
      completed: [...new Set(completed)],
      artifacts: progress?.artifacts ?? [],
    },
  };
}

/** Eve keeps the actual request as its own user message so files and tool continuity survive. */
export function conversationContext(options: Conversation, current?: string) {
  const { speaker, origin, destination, context, environment } = options;
  return JSON.stringify({
    speaker,
    origin,
    environment: environment && {
      ...(destination && {
        guild: guildId,
        channel: destination.parent,
        thread: destination.thread,
      }),
      capabilities: environment.capabilities,
      knowledge: environment.knowledge?.map(({ kind, content }) => ({ kind, content })),
      work: environment.work,
    },
    evidence: context?.slice(0, 6000),
    current,
  }).replaceAll("<", "\\u003c");
}
