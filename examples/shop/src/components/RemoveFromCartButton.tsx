'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { useCart } from '@/components/CartProvider';

export function RemoveFromCartButton({ productId, name }: { productId: number; name: string }) {
  const { removeItem } = useCart();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [failed, setFailed] = useState(false);

  return (
    <>
      <button
        type="button"
        className="link-button"
        disabled={pending}
        aria-label={`Remove ${name}`}
        onClick={() => {
          setFailed(false);
          startTransition(async () => {
            // Caught here: an error thrown in a transition would replace the
            // whole page with the error screen.
            try {
              await removeItem(productId);
              router.refresh(); // re-render the server-rendered cart page
            } catch (error) {
              console.error('Could not remove from the cart:', error);
              setFailed(true);
            }
          });
        }}
      >
        Remove
      </button>
      {failed && (
        <span className="error" role="alert">
          {' '}
          Couldn&apos;t remove it. Try again.
        </span>
      )}
    </>
  );
}
