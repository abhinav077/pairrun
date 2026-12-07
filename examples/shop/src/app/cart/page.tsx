import type { Metadata } from 'next';
import Link from 'next/link';

import { RemoveFromCartButton } from '@/components/RemoveFromCartButton';
import { getCart, getCartId } from '@/lib/cart';
import { formatPrice } from '@/lib/money';

export const metadata: Metadata = { title: 'Cart' };

export default async function CartPage() {
  const cart = await getCart(await getCartId());

  if (cart.lines.length === 0) {
    return (
      <>
        <h1 className="page-title">Your cart</h1>
        <p>
          Your cart is empty.{' '}
          <Link href="/" prefetch={false}>
            Keep shopping
          </Link>
        </p>
      </>
    );
  }

  return (
    <>
      <h1 className="page-title">Your cart</h1>
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col">Quantity</th>
              <th scope="col">Total</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {cart.lines.map((line) => (
              <tr key={line.productId}>
                <td>
                  <Link href={`/products/${line.slug}`} prefetch={false}>
                    {line.name}
                  </Link>
                </td>
                <td>{line.quantity}</td>
                <td>{formatPrice(line.quantity * line.priceCents)}</td>
                <td>
                  <RemoveFromCartButton productId={line.productId} name={line.name} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="subtotal">
        Subtotal <strong>{formatPrice(cart.subtotalCents)}</strong>
      </p>
      <Link href="/checkout" prefetch={false} className="button">
        Checkout
      </Link>
    </>
  );
}
