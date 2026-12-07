// Placing and reading orders.

import { asc, desc, eq, inArray, sum } from 'drizzle-orm';

import { db } from '@/db';
import { cartItems, orderItems, orders, products } from '@/db/schema';

export interface OrderInput {
  cartId: string;
  userId: number | null;
  name: string;
  email: string;
  address: string;
}

export interface OrderLine {
  productId: number;
  slug: string;
  name: string;
  quantity: number;
  priceCents: number;
}

export interface Order {
  id: number;
  userId: number | null;
  cartId: string | null;
  name: string;
  email: string;
  address: string;
  totalCents: number;
  createdAt: Date;
  lines: OrderLine[];
}

export interface OrderSummary {
  id: number;
  totalCents: number;
  itemCount: number;
  createdAt: Date;
}

/**
 * Turns the cart into an order at today's prices and empties the cart, all in
 * one transaction. Returns the new order's id, or null if the cart was empty.
 */
export async function placeOrder(input: OrderInput): Promise<number | null> {
  return db.transaction(async (tx) => {
    // Empty the cart first, and order exactly what that took out. The delete
    // locks the cart's rows, so a second submit of the same cart waits, then
    // finds it empty, and an item added meanwhile stays in the cart. In a rare
    // race (two submits and an add to the same cart at once), Postgres can see
    // a deadlock and cancel one of them: that request fails and changes nothing.
    const taken = await tx
      .delete(cartItems)
      .where(eq(cartItems.cartId, input.cartId))
      .returning({ productId: cartItems.productId, quantity: cartItems.quantity });
    if (taken.length === 0) return null;

    const productIds = taken.map((line) => line.productId);
    const prices = await tx
      .select({ id: products.id, priceCents: products.priceCents })
      .from(products)
      .where(inArray(products.id, productIds));
    const priceOf = new Map(prices.map((product) => [product.id, product.priceCents]));
    const lines = taken.map((line) => {
      const priceCents = priceOf.get(line.productId);
      if (priceCents === undefined) throw new Error(`No price for product ${line.productId}`);
      return { ...line, priceCents };
    });

    const totalCents = lines.reduce((total, line) => total + line.quantity * line.priceCents, 0);
    const [order] = await tx
      .insert(orders)
      .values({ ...input, totalCents })
      .returning({ id: orders.id });
    if (order === undefined) throw new Error('Insert into orders returned no row');

    await tx.insert(orderItems).values(lines.map((line) => ({ orderId: order.id, ...line })));
    return order.id;
  });
}

export async function getOrder(id: number): Promise<Order | undefined> {
  const [order] = await db.select().from(orders).where(eq(orders.id, id));
  if (order === undefined) return undefined;
  const lines = await db
    .select({
      productId: products.id,
      slug: products.slug,
      name: products.name,
      quantity: orderItems.quantity,
      priceCents: orderItems.priceCents,
    })
    .from(orderItems)
    .innerJoin(products, eq(products.id, orderItems.productId))
    .where(eq(orderItems.orderId, id))
    .orderBy(asc(products.id));
  return { ...order, lines };
}

export async function listOrders(userId: number): Promise<OrderSummary[]> {
  const rows = await db
    .select({
      id: orders.id,
      totalCents: orders.totalCents,
      createdAt: orders.createdAt,
      itemCount: sum(orderItems.quantity),
    })
    .from(orders)
    .innerJoin(orderItems, eq(orderItems.orderId, orders.id))
    .where(eq(orders.userId, userId))
    .groupBy(orders.id)
    .orderBy(desc(orders.createdAt));
  return rows.map((row) => ({ ...row, itemCount: Number(row.itemCount ?? 0) }));
}
