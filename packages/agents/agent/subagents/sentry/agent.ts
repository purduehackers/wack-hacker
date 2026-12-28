import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { SENTRY_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, SENTRY_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Monitor errors, inspect events and stack traces, manage releases, review performance, and configure alerts across Sentry projects.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
