import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { CLOUDFLARE_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, CLOUDFLARE_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Manage Cloudflare DNS, Email Routing, and transactional email sending. When the user asks about DNS records for a Purdue Hackers domain, where mail to an address forwards, or sending a one-off transactional email.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
