import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { GITHUB_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, GITHUB_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Manage GitHub repositories, issues, pull requests, CI/CD workflows, deployments, code browsing, packages, projects, and organization settings.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
