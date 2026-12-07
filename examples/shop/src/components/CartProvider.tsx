'use client';

// The cart as the browser sees it: loaded once per page load from /api/cart,
// then kept up to date by the add and remove calls. Shared through context so
// every component reads the same copy.

import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

import type { Cart } from '@/lib/cart';

interface CartContextValue {
  /** null until the first load finishes. */
  cart: Cart | null;
  addItem: (productId: number) => Promise<void>;
  removeItem: (productId: number) => Promise<void>;
  /** After an order is placed: the server has already emptied the cart. */
  clear: () => void;
}

const CartContext = createContext<CartContextValue | null>(null);

const EMPTY_CART: Cart = { lines: [], itemCount: 0, subtotalCents: 0 };

async function readCart(response: Response): Promise<Cart> {
  if (!response.ok) throw new Error(`Cart request failed with status ${response.status}`);
  return (await response.json()) as Cart;
}

export function CartProvider({ children }: { children: ReactNode }) {
  const [cart, setCart] = useState<Cart | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/cart')
      .then(readCart)
      .then(
        (loaded) => {
          // Unless an add or remove already answered with a newer cart.
          if (active) setCart((current) => current ?? loaded);
        },
        (error: unknown) => {
          console.error('Could not load the cart:', error);
        },
      );
    return () => {
      active = false;
    };
  }, []);

  const addItem = useCallback(async (productId: number) => {
    const response = await fetch('/api/cart', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productId, quantity: 1 }),
    });
    setCart(await readCart(response));
  }, []);

  const removeItem = useCallback(async (productId: number) => {
    const response = await fetch(`/api/cart?productId=${productId}`, { method: 'DELETE' });
    setCart(await readCart(response));
  }, []);

  const clear = useCallback(() => {
    setCart(EMPTY_CART);
  }, []);

  const value = useMemo(
    () => ({ cart, addItem, removeItem, clear }),
    [cart, addItem, removeItem, clear],
  );
  return <CartContext value={value}>{children}</CartContext>;
}

export function useCart(): CartContextValue {
  const value = use(CartContext);
  if (value === null) throw new Error('useCart() needs a <CartProvider> above it');
  return value;
}
