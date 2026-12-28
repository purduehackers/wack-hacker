import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { NOTION_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, NOTION_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Manage Notion workspace — pages, databases, and comments. When the user asks about direct Notion operations — creating/editing pages, querying databases, reading content, or managing comments.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
