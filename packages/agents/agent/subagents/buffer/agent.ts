import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { BUFFER_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, BUFFER_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Manage Buffer social publishing, drafts, queues, ideas, content, notes, tags, templates, audio and post analytics through its complete public API.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
