import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { DISCORD_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, DISCORD_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Manage the Discord server — channels, roles, members, messages, webhooks, scheduled events, " +
          "threads, emojis, stickers, invites, moderation, audit logs, and server settings.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
