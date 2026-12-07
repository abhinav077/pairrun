'use client';

import Link from 'next/link';

import { useCart } from '@/components/CartProvider';

/** The header's cart link, with the number of items. */
export function CartLink() {
  const { cart } = useCart();
  const count = cart?.itemCount ?? 0;
  return (
    <Link
      href="/cart"
      prefetch={false}
      className="cart-link"
      aria-label={`Cart, ${count} ${count === 1 ? 'item' : 'items'}`}
    >
      Cart
      <span className="badge" aria-hidden="true">
        {count}
      </span>
    </Link>
  );
}
