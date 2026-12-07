'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';

import { useCart } from '@/components/CartProvider';

export function RemoveFromCartButton({ productId, name }: { productId: number; name: string }) {
  const { removeItem } = useCart();
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  return (
    <button
      type="button"
      className="link-button"
      disabled={pending}
      aria-label={`Remove ${name}`}
      onClick={() => {
        startTransition(async () => {
          await removeItem(productId);
          router.refresh(); // re-render the server-rendered cart page
        });
      }}
    >
      Remove
    </button>
  );
}
