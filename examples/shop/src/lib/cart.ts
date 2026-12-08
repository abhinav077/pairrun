// The cart. It belongs to a browser: a random id in the `cart_id` cookie.

import { asc, eq, and, sql } from 'drizzle-orm';
import { cookies } from 'next/headers';

import { db } from '@/db';
import { cartItems, products } from '@/db/schema';

export const CART_COOKIE = 'cart_id';

export const CART_COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'lax',
  path: '/',
  maxAge: 60 * 60 * 24 * 30, // 30 days
} as const;

export interface CartLine {
  productId: number;
  slug: string;
  name: string;
  priceCents: number;
  quantity: number;
}

export interface Cart {
  lines: CartLine[];
  itemCount: number;
  subtotalCents: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The browser's cart id, if it has a valid one. */
export async function getCartId(): Promise<string | undefined> {
  const value = (await cookies()).get(CART_COOKIE)?.value;
  return value !== undefined && UUID.test(value) ? value : undefined;
}

export function newCartId(): string {
  return crypto.randomUUID();
}

export async function getCart(cartId: string | undefined): Promise<Cart> {
  if (cartId === undefined) return { lines: [], itemCount: 0, subtotalCents: 0 };
  const lines = await db
    .select({
      productId: products.id,
      slug: products.slug,
      name: products.name,
      priceCents: products.priceCents,
      quantity: cartItems.quantity,
    })
    .from(cartItems)
    .innerJoin(products, eq(products.id, cartItems.productId))
    .where(eq(cartItems.cartId, cartId))
    .orderBy(asc(cartItems.addedAt), asc(cartItems.productId));
  return {
    lines,
    itemCount: lines.reduce((sum, line) => sum + line.quantity, 0),
    subtotalCents: lines.reduce((sum, line) => sum + line.quantity * line.priceCents, 0),
  };
}

export async function productExists(productId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: products.id })
    .from(products)
    .where(eq(products.id, productId));
  return row !== undefined;
}

/** The most of one product a cart can hold. It also keeps any order total inside an integer. */
export const MAX_QUANTITY = 99;

/** Adds to the line's quantity (up to MAX_QUANTITY), or starts a new line. */
export async function addToCart(
  cartId: string,
  productId: number,
  quantity: number,
): Promise<void> {
  await db
    .insert(cartItems)
    .values({ cartId, productId, quantity })
    .onConflictDoUpdate({
      target: [cartItems.cartId, cartItems.productId],
      set: {
        quantity: sql`least(${cartItems.quantity} + excluded.quantity, ${MAX_QUANTITY})`,
      },
    });
}

export async function removeFromCart(cartId: string, productId: number): Promise<void> {
  await db
    .delete(cartItems)
    .where(and(eq(cartItems.cartId, cartId), eq(cartItems.productId, productId)));
}
