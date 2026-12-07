'use client';

import { useEffect } from 'react';

import { usePlanted } from '@/lib/planted-client';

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
  const consoleError = usePlanted('console-error');
  const uncaughtError = usePlanted('uncaught-error');

  useEffect(() => {
    rememberView(productId, consoleError);
    // Analytics waits until the page has settled.
    const timer = setTimeout(() => {
      if (uncaughtError) {
        // Planted regression (uncaught-error): assumes an analytics script is
        // loaded. This shop has none, so this throws a TypeError nobody catches.
        window.analytics!.track('product_viewed', { productId });
      } else {
        window.analytics?.track('product_viewed', { productId });
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [productId, consoleError, uncaughtError]);

  return null;
}

function rememberView(productId: number, misspeltKey: boolean): void {
  try {
    // Planted regression (console-error): reads the list under a misspelt key
    // that nothing writes, so it always gets nothing and falls back to '',
    // which isn't valid JSON. JSON.parse throws on every product page, and the
    // catch below logs an error.
    const stored = misspeltKey
      ? (localStorage.getItem('recently_viewed') ?? '')
      : (localStorage.getItem(STORAGE_KEY) ?? '[]');
    const viewed = JSON.parse(stored) as number[];
    const updated = [productId, ...viewed.filter((id) => id !== productId)];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(updated.slice(0, MAX_REMEMBERED)));
  } catch (error) {
    console.error('Could not update the recently viewed products:', error);
  }
}
