import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { COMMIT_OVERFLOW_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, COMMIT_OVERFLOW_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Purdue Hackers' Commit Overflow winter build season. When the user wants a member's project, stats, streaks or recent updates, community progress, a project card, or to save (publish with 🟩) or unsave a Commit Overflow post.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
