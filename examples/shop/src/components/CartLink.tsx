'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import { useCart } from '@/components/CartProvider';
import type { Cart } from '@/lib/cart';
import { usePlanted } from '@/lib/planted-client';

/** The header's cart link, with the number of items. */
export function CartLink() {
  const { cart } = useCart();
  const ownCount = useOwnCartCount(usePlanted('duplicate-request'));
  const count = cart?.itemCount ?? ownCount ?? 0;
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

/**
 * Planted regression (duplicate-request): the link loads the cart again by
 * itself, although CartProvider has already loaded it, so every page asks
 * /api/cart twice. Does nothing unless `enabled`.
 */
function useOwnCartCount(enabled: boolean): number | null {
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    fetch('/api/cart')
      .then((response) => response.json() as Promise<Cart>)
      .then(
        (cart) => {
          if (active) setCount(cart.itemCount);
        },
        () => {
          // The badge still has the shared cart.
        },
      );
    return () => {
      active = false;
    };
  }, [enabled]);

  return count;
}
