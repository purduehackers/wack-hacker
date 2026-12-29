import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { NotFound } from "../../../../../../shared/core/errors.ts";
import { wireNull } from "../../../../../../shared/core/json.ts";
import { tursoConfig } from "../../../env.ts";
import { type Db, getDb, shoppingCartItems, shoppingCarts } from "../../../shared/db/index.ts";
import type { CartMutation, CartSnapshot, NewCartItemInput } from "./shopping-types.ts";

const GLOBAL_CART_ID = "global";
const globalCart = eq(shoppingCarts.id, GLOBAL_CART_ID);
const globalItems = eq(shoppingCartItems.cartId, GLOBAL_CART_ID);

function db() {
  return getDb(tursoConfig());
}

function readItems(connection: Pick<Db, "select">) {
  return connection
    .select()
    .from(shoppingCartItems)
    .where(globalItems)
    .orderBy(shoppingCartItems.addedAt);
}

async function touchCart(tx: Pick<Db, "update">) {
  const updatedAt = new Date().toISOString();
  await tx.update(shoppingCarts).set({ updatedAt }).where(globalCart);
  return updatedAt;
}

/** A null timestamp distinguishes a new cart from one that someone emptied. */
export async function getCart(): Promise<CartSnapshot> {
  const [cart] = await db()
    .select({ updatedAt: shoppingCarts.updatedAt })
    .from(shoppingCarts)
    .where(globalCart);
  const items = await readItems(db());
  return { items, updatedAt: cart?.updatedAt ?? wireNull };
}

/** Repeated additions increase the quantity and refresh the product title and price. */
export async function addCartItem(input: NewCartItemInput): Promise<CartMutation> {
  return db().transaction(async (tx) => {
    await tx.insert(shoppingCarts).values({ id: GLOBAL_CART_ID }).onConflictDoNothing();
    const [affectedItem] = await tx
      .insert(shoppingCartItems)
      .values({
        cartId: GLOBAL_CART_ID,
        asin: input.asin,
        title: input.title,
        price: input.price,
        quantity: input.quantity,
      })
      .onConflictDoUpdate({
        target: [shoppingCartItems.cartId, shoppingCartItems.asin],
        set: {
          quantity: sql`${shoppingCartItems.quantity} + ${input.quantity}`,
          title: input.title,
          price: input.price,
        },
      })
      .returning();
    if (affectedItem === undefined) panic("Shopping cart insert returned no item");
    const updatedAt = await touchCart(tx);
    return { item: affectedItem, snapshot: { items: await readItems(tx), updatedAt } };
  });
}

/** Return the original item and the new cart together. A zero quantity removes the item. */
export async function setCartItemQuantity(
  asin: string,
  quantity: number,
): Promise<Result<CartMutation, NotFound>> {
  return db().transaction(async (tx) => {
    const target = and(globalItems, eq(shoppingCartItems.asin, asin));
    const [existing] = await tx.select().from(shoppingCartItems).where(target);
    if (existing === undefined) return Result.err(new NotFound({ kind: "cart item", id: asin }));
    if (quantity === 0) await tx.delete(shoppingCartItems).where(target);
    else await tx.update(shoppingCartItems).set({ quantity }).where(target);
    const updatedAt = await touchCart(tx);
    return Result.ok({ item: existing, snapshot: { items: await readItems(tx), updatedAt } });
  });
}

/** Clear every shared item and record the change even if the cart starts empty. */
export async function clearCart(): Promise<void> {
  await db().transaction(async (tx) => {
    await tx.insert(shoppingCarts).values({ id: GLOBAL_CART_ID }).onConflictDoNothing();
    await tx.delete(shoppingCartItems).where(globalItems);
    await touchCart(tx);
  });
}
