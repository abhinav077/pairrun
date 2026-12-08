'use client';

import { useState, useSyncExternalStore } from 'react';

import { useCart } from '@/components/CartProvider';
import { usePlanted } from '@/lib/planted-client';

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
  const slowClick = usePlanted('slow-click');
  const [state, setState] = useState<'idle' | 'adding' | 'added'>('idle');

  async function handleClick() {
    // Planted regression (slow-click): 250 ms of work on the main thread before
    // the button reacts, standing in for something like re-sorting recommendations.
    if (slowClick) blockMainThread(250);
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

/** Keeps the browser busy for `ms` milliseconds. Nothing else can happen meanwhile. */
function blockMainThread(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Busy on purpose.
  }
}
