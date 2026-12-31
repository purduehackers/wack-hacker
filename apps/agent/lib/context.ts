/** @fileoverview One Discord context projection. Authority comes from the caller, never from quotes. */

import { guildId } from "./access.ts";
import { archiveToken, credentials, hasCredentials, projectComputer } from "./connections.ts";
import { workspaceConfig } from "./database.ts";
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
  destination?: { parent: string; thread: string; organizer?: boolean };
  environment?: {
    capabilities: Capability[];
    knowledge?: MemoryHit[];
    work?: CurrentWork;
    attachments?: number;
  };
  context?: string;
}

/** Describe work available here without loading tool implementations or consulting profile labels. */
function abilities(grants: Capability[]) {
  const storage = workspaceConfig().success;
  const examples = {
    "public.read": "Look up Hack Night, research public sources and help debug projects",
    "public.create":
      storage && "Create charts, CSVs and Commit Overflow avatars as Discord attachments",
    "history.search":
      hasCredentials(["DISCORD_BOT_TOKEN"]) &&
      (archiveToken()
        ? "Search Discord history with Alexandria or Discord search. Cite accessible original messages"
        : "Search Discord messages across channels with Discord search and cite accessible originals"),
    "organization.read":
      "Investigate project issues and answer with organizer records from connected services",
    "organization.draft": "Prepare project plans, announcements and drafts",
    "organization.write":
      storage &&
      "Request approval to post announcements, change roles or update connected services",
    "workspace.virtual":
      storage &&
      "Run Python, JavaScript or shell commands with curl and keep files for this session",
    "workspace.native":
      storage && "Run Linux programs with internet access, download files and process audio",
    "memory.propose": storage && "Propose decisions and procedures for review",
    "memory.review": storage && "Review and correct shared knowledge",
  } satisfies Record<Capability, string | false>;
  const available = [];
  for (const key of grants) {
    const description = examples[key];
    if (description) available.push(description);
  }
  if (
    grants.includes("public.read") &&
    hasCredentials(["COMMIT_OVERFLOW_SECRET", "DISCORD_BOT_TOKEN"])
  )
    available.push("Look up Commit Overflow project cards, updates and community progress");
  if (grants.includes("organization.read")) {
    const providers = [...credentials]
      .filter(([, keys]) => hasCredentials(keys))
      .map(([name]) => name);
    if (providers.length) available.push("Configured services include " + providers.join(", "));
    if (
      storage &&
      grants.includes("workspace.native") &&
      grants.includes("organization.draft") &&
      projectComputer()
    )
      available.push("Resume projects and install dependencies on the shared organizer computer");
  }
  return available;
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
        audience: destination.organizer ? "organizers" : "public",
        channel: destination.parent,
        thread: destination.thread,
      }),
      capabilities: environment.capabilities,
      attachments: environment.attachments,
      abilities: speaker ? abilities(environment.capabilities) : undefined,
      knowledge: environment.knowledge?.map(({ kind, content }) => ({ kind, content })),
      work: environment.work,
    },
    evidence: context?.slice(0, 6000),
    current,
  }).replaceAll("<", "\\u003c");
}
