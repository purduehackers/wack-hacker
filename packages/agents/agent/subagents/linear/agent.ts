import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { LINEAR_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, LINEAR_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Manage Linear issues, projects, initiatives, documents, cycles, labels, teams, and users. " +
          "Use for project management, issues, tickets, sprints, epics, status updates, or Linear workspace data.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
