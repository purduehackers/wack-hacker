import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { SUBAGENT_OUTPUT_SCHEMA } from "../../lib/subagent-output.ts";
import { COMMIT_OVERFLOW_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic({
  events: {
    "turn.started": (_event, ctx) => {
      if (
        !subagentDiscoverable(ctx.session.auth.current, COMMIT_OVERFLOW_RUNTIME.subagentDescriptor)
      ) {
        return undefined;
      }
      return defineAgent({
        description:
          "Purdue Hackers' Commit Overflow winter build season. When the user wants a member's project, stats, streaks or recent updates, community progress, a rendered progress card, or to save (publish with 🟩) or unsave a Commit Overflow post.",
        ...AGENT_MODEL,
        outputSchema: SUBAGENT_OUTPUT_SCHEMA,
      });
    },
  },
});
