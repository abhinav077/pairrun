'use client';

import { useState, useSyncExternalStore } from 'react';

import { useCart } from '@/components/CartProvider';

const noSubscription = () => () => {};

/** False while the server renders and the page hydrates; true once React runs in the browser. */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
}

export function AddToCartButton({ productId }: { productId: number }) {
  const { addItem } = useCart();
  const hydrated = useHydrated();
  const [state, setState] = useState<'idle' | 'adding' | 'added'>('idle');

  async function handleClick() {
    setState('adding');
    try {
      await addItem(productId);
      setState('added');
    } catch (error) {
      console.error('Could not add to the cart:', error);
      setState('idle');
    }
  }

  return (
    // Disabled until hydrated: before that, a click would do nothing.
    <button
      type="button"
      className="button"
      onClick={() => void handleClick()}
      disabled={!hydrated || state === 'adding'}
    >
      {state === 'added' ? 'Added to cart' : 'Add to cart'}
    </button>
  );
}
