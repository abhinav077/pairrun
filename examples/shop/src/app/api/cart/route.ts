// The cart API the browser uses: GET reads the cart, POST adds a product,
// DELETE removes one. Each answers with the whole cart.

import { cookies } from 'next/headers';

import {
  addToCart,
  CART_COOKIE,
  CART_COOKIE_OPTIONS,
  getCart,
  getCartId,
  newCartId,
  productExists,
  removeFromCart,
} from '@/lib/cart';

export async function GET(): Promise<Response> {
  return Response.json(await getCart(await getCartId()));
}

export async function POST(request: Request): Promise<Response> {
  // Only JSON: a plain HTML form on another site can't send it without asking first (CORS).
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    return new Response('Expected JSON', { status: 415 });
  }
  const body = (await request.json().catch(() => null)) as {
    productId?: unknown;
    quantity?: unknown;
  } | null;
  const productId = Number(body?.productId);
  const quantity = Number(body?.quantity ?? 1);
  if (!isPositiveInteger(productId) || !isPositiveInteger(quantity) || quantity > 99) {
    return new Response('Expected { productId, quantity } as positive integers', { status: 400 });
  }
  if (!(await productExists(productId))) return new Response('No such product', { status: 404 });

  const cartId = (await getCartId()) ?? newCartId();
  await addToCart(cartId, productId, quantity);
  (await cookies()).set(CART_COOKIE, cartId, CART_COOKIE_OPTIONS);
  return Response.json(await getCart(cartId));
}

export async function DELETE(request: Request): Promise<Response> {
  const productId = Number(new URL(request.url).searchParams.get('productId'));
  if (!isPositiveInteger(productId)) return new Response('Expected ?productId=', { status: 400 });
  const cartId = await getCartId();
  if (cartId !== undefined) await removeFromCart(cartId, productId);
  return Response.json(await getCart(cartId));
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
