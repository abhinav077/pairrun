import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { CartProvider } from '@/components/CartProvider';
import { Header } from '@/components/Header';

import './globals.css';

export const metadata: Metadata = {
  title: { default: 'pairrun shop', template: '%s · pairrun shop' },
  description: 'A small example shop for trying pairrun.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <CartProvider>
          <Header />
          <main className="container main">{children}</main>
          <footer className="container footer">
            An example shop for trying <a href="https://github.com/abhinav077/pairrun">pairrun</a>.
            Nothing here is for sale.
          </footer>
        </CartProvider>
      </body>
    </html>
  );
}
