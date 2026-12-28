/** @fileoverview Keep cart mutations in the organizer skill and expose both reads in the base catalog. */

import type { DomainToolSpec } from "../../../lib/policy/domain-tools.ts";
import type { IntegrationSkillDefinition } from "../../../lib/policy/skill-catalog.ts";
import cartDoc from "./skill_defs/cart.md" with { type: "text" };
import { search_products } from "./tool_defs/base/search_products.ts";
import { view_cart } from "./tool_defs/base/view_cart.ts";
import { add_to_cart } from "./tool_defs/cart/add_to_cart.ts";
import { clear_cart } from "./tool_defs/cart/clear_cart.ts";
import { remove_from_cart } from "./tool_defs/cart/remove_from_cart.ts";
import { update_quantity } from "./tool_defs/cart/update_quantity.ts";

export const SHOPPING_TOOLS = {
  add_to_cart,
  clear_cart,
  remove_from_cart,
  search_products,
  update_quantity,
  view_cart,
} as const satisfies Record<string, DomainToolSpec>;

export type ShoppingToolName = keyof typeof SHOPPING_TOOLS;

export const SHOPPING_BASE_TOOL_NAMES = ["search_products", "view_cart"] as const;

export const SHOPPING_SKILLS = [
  {
    name: "cart",
    minRole: "organizer",
    doc: cartDoc,
    tools: ["add_to_cart", "remove_from_cart", "update_quantity", "clear_cart"],
  },
] as const satisfies readonly IntegrationSkillDefinition[];
