// The cart API the browser uses: GET reads the cart, POST adds a product,
// DELETE removes one. Each answers with the whole cart.

import { cookies } from 'next/headers';

import {
  addToCart,
  CART_COOKIE,
  CART_COOKIE_OPTIONS,
  getCart,
  getCartId,
  MAX_QUANTITY,
  newCartId,
  productExists,
  removeFromCart,
} from '@/lib/cart';
import { parseId } from '@/lib/ids';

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
  const productId = parseId(body?.productId);
  const quantity = body?.quantity ?? 1;
  if (
    productId === null ||
    typeof quantity !== 'number' ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > MAX_QUANTITY
  ) {
    return new Response('Expected { productId, quantity } as positive integers', { status: 400 });
  }
  if (!(await productExists(productId))) return new Response('No such product', { status: 404 });

  const cartId = (await getCartId()) ?? newCartId();
  await addToCart(cartId, productId, quantity);
  (await cookies()).set(CART_COOKIE, cartId, CART_COOKIE_OPTIONS);
  return Response.json(await getCart(cartId));
}

export async function DELETE(request: Request): Promise<Response> {
  const productId = parseId(new URL(request.url).searchParams.get('productId'));
  if (productId === null) return new Response('Expected ?productId=', { status: 400 });
  const cartId = await getCartId();
  if (cartId !== undefined) await removeFromCart(cartId, productId);
  return Response.json(await getCart(cartId));
}
