import { wireNull } from "@repo/shared/json";
import { defineAgent, defineDynamic } from "eve";

import { AGENT_MODEL } from "../../lib/model.ts";
import { subagentDiscoverable } from "../../lib/policy/discovery.ts";
import { SHOPPING_RUNTIME } from "./lib/runtime.ts";

export default defineDynamic((ctx) =>
  subagentDiscoverable(ctx.session.auth.current, SHOPPING_RUNTIME.subagentDescriptor)
    ? defineAgent({
        description:
          "Search Amazon and manage a shared virtual shopping cart (wishlist — no real checkout). When the user wants to search Amazon products, add/remove items from the team cart, or view the shared cart.",
        ...AGENT_MODEL,
      })
    : wireNull,
);
