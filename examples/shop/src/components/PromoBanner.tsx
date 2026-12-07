'use client';

import { useEffect, useState } from 'react';

import { usePlanted } from '@/lib/planted-client';

interface Promo {
  title: string;
  text: string;
}

/**
 * The promotion at the top of the home page. It's loaded after the page shows,
 * so a slow promotions service never holds the page up. Its space is reserved
 * in CSS (.promo has a fixed height), so nothing moves when it arrives.
 */
export function PromoBanner() {
  const shiftsLayout = usePlanted('layout-shift');
  const [promo, setPromo] = useState<Promo | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/promo')
      .then((response) => response.json() as Promise<Promo>)
      .then(
        (loaded) => {
          if (active) setPromo(loaded);
        },
        () => {
          // No promotion today; the page is fine without one.
        },
      );
    return () => {
      active = false;
    };
  }, []);

  // Planted regression (layout-shift): shows nothing until the promotion arrives,
  // so no space is kept for it and everything below jumps down when it does.
  if (shiftsLayout && promo === null) return null;

  return (
    <section className="promo" aria-label="Promotion">
      {promo !== null && (
        <>
          <h2>{promo.title}</h2>
          <p>{promo.text}</p>
        </>
      )}
    </section>
  );
}
