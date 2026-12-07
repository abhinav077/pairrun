import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { CartProvider } from '@/components/CartProvider';
import { Header } from '@/components/Header';
import { isPlanted, plantedRegressions } from '@/lib/planted';
import { PlantedProvider } from '@/lib/planted-client';

import './globals.css';

const PAIRRUN_URL = 'https://github.com/abhinav077/pairrun';

export const metadata: Metadata = {
  title: { default: 'pairrun shop', template: '%s · pairrun shop' },
  description: 'A small example shop for trying pairrun.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        {/* Planted regression (third-party-script): a chat widget's loader on every page. */}
        {isPlanted('third-party-script') && (
          <script async src="https://cdn.chat-widget.example/loader.js" />
        )}
        <PlantedProvider planted={plantedRegressions()}>
          <CartProvider>
            <Header />
            <main className="container main">{children}</main>
            <footer className="container footer">
              An example shop for trying <a href={PAIRRUN_URL}>pairrun</a>. Nothing here is for
              sale.
            </footer>
          </CartProvider>
        </PlantedProvider>
      </body>
    </html>
  );
}
