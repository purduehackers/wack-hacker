import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { SUBAGENT_OUTPUT_SCHEMA } from "../../lib/subagent-output.ts";
import { DISCORD_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic({
  events: {
    "turn.started": (_event, ctx) => {
      if (ctx.session.auth.current?.attributes.alexandriaRequested === "1") return undefined;
      if (!subagentDiscoverable(ctx.session.auth.current, DISCORD_RUNTIME.subagentDescriptor)) {
        return undefined;
      }
      return defineAgent({
        description:
          "Manage the Discord server — channels, roles, members, messages, webhooks, scheduled events, " +
          "threads, emojis, stickers, invites, moderation, audit logs, and server settings.",
        ...AGENT_MODEL,
        outputSchema: SUBAGENT_OUTPUT_SCHEMA,
      });
    },
  },
});
