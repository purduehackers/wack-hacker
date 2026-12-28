import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { FIGMA_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, FIGMA_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Browse and manage Figma files, components, styles, variables, comments, and webhooks. When the user asks about Figma designs, files, components, styles, design tokens, variables, comments, or dev resources.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
