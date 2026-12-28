import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { FINANCE_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, FINANCE_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Look up Hack Club Bank balances, transactions, donations, invoices, card charges, and transfers for Purdue Hackers. When the user asks about money, budget, balance, donations, sponsor invoices, card spend, microgrant spend, receipts, or finances.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
