import type { CartItem, PublicCartItem } from "./shopping-types.ts";

/** Exclude internal row and cart identifiers from model output. */
export function toPublic(item: CartItem): PublicCartItem {
  return {
    asin: item.asin,
    title: item.title,
    price: item.price,
    quantity: item.quantity,
    added_at: item.addedAt,
  };
}

/** Count units and round the total once, even when a tool displays only one page. */
export function summarize(items: CartItem[]) {
  let subtotal = 0;
  let count = 0;
  for (const entry of items) {
    subtotal += entry.price * entry.quantity;
    count += entry.quantity;
  }
  return { subtotal: Number(subtotal.toFixed(2)), item_count: count };
}
