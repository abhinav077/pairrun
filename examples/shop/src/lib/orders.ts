// Placing and reading orders.

import { asc, desc, eq, sum } from 'drizzle-orm';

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
    const lines = await tx
      .select({
        productId: products.id,
        quantity: cartItems.quantity,
        priceCents: products.priceCents,
      })
      .from(cartItems)
      .innerJoin(products, eq(products.id, cartItems.productId))
      .where(eq(cartItems.cartId, input.cartId));
    if (lines.length === 0) return null;

    const totalCents = lines.reduce((total, line) => total + line.quantity * line.priceCents, 0);
    const [order] = await tx
      .insert(orders)
      .values({ ...input, totalCents })
      .returning({ id: orders.id });
    if (order === undefined) throw new Error('Insert into orders returned no row');

    await tx.insert(orderItems).values(lines.map((line) => ({ orderId: order.id, ...line })));
    await tx.delete(cartItems).where(eq(cartItems.cartId, input.cartId));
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
