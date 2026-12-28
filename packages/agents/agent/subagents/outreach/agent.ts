import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { OUTREACH_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, OUTREACH_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Drive the Notion-based CRM — query Companies/Contacts/Deals, enrich leads with verified email addresses, and send individual outreach mail recorded against the row that received it. When the user asks about the CRM, sponsorships, donors, leads, outreach emails, Deals, or sales pipeline activity.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
