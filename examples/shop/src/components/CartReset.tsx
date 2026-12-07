'use client';

import { useEffect } from 'react';

import { useCart } from '@/components/CartProvider';

/** After an order: the server emptied the cart, so empty the header's copy too. */
export function CartReset() {
  const { clear } = useCart();
  useEffect(() => {
    clear();
  }, [clear]);
  return null;
}
