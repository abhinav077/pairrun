'use client';

import { useEffect } from 'react';

const STORAGE_KEY = 'recently-viewed';
const MAX_REMEMBERED = 8;

declare global {
  interface Window {
    /** A site analytics script, when one is installed. This shop has none. */
    analytics?: { track: (event: string, properties: Record<string, unknown>) => void };
  }
}

/**
 * On a product page: remembers the product in the browser's recently viewed
 * list, and reports the view to analytics if an analytics script is loaded.
 */
export function ViewTracker({ productId }: { productId: number }) {
  useEffect(() => {
    rememberView(productId);
    // Analytics waits until the page has settled.
    const timer = setTimeout(() => {
      window.analytics?.track('product_viewed', { productId });
    }, 0);
    return () => clearTimeout(timer);
  }, [productId]);

  return null;
}

function rememberView(productId: number): void {
  try {
    const viewed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]') as number[];
    const updated = [productId, ...viewed.filter((id) => id !== productId)];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(updated.slice(0, MAX_REMEMBERED)));
  } catch (error) {
    console.error('Could not update the recently viewed products:', error);
  }
}
