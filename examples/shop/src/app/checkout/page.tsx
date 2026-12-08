import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import { CheckoutForm } from '@/components/CheckoutForm';
import { getCurrentUser } from '@/lib/auth';
import { getCart, getCartId } from '@/lib/cart';
import { formatPrice } from '@/lib/money';

export const metadata: Metadata = { title: 'Checkout' };

export default async function CheckoutPage() {
  const [cart, user] = await Promise.all([getCart(await getCartId()), getCurrentUser()]);
  if (cart.lines.length === 0) redirect('/cart');

  return (
    <>
      <h1 className="page-title">Checkout</h1>
      <div className="checkout">
        <CheckoutForm name={user?.name ?? ''} email={user?.email ?? ''} />
        <aside className="summary" aria-labelledby="summary-title">
          <h2 id="summary-title">Order summary</h2>
          <ul>
            {cart.lines.map((line) => (
              <li key={line.productId}>
                <span>
                  {line.name} × {line.quantity}
                </span>
                <span>{formatPrice(line.quantity * line.priceCents)}</span>
              </li>
            ))}
          </ul>
          <p className="subtotal">
            Total <strong>{formatPrice(cart.subtotalCents)}</strong>
          </p>
        </aside>
      </div>
    </>
  );
}
