'use client';

import { useEffect, useState } from 'react';

interface Promo {
  title: string;
  text: string;
}

/**
 * The promotion at the top of the home page. It's loaded after the page shows,
 * so a slow promotions service never holds the page up. Its space is reserved
 * in CSS (.promo has a min-height), so nothing moves when it arrives.
 */
export function PromoBanner() {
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
