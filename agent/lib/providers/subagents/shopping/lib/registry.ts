/** @fileoverview Deferred shopping operations for the Eve agent. */
import type { DomainToolSpec } from "../../../lib/policy/domain-tools.ts";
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
