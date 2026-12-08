// Checks that run once when the Node.js server starts (see instrumentation.ts).
// It says which planted regressions are on, and stops the server if PLANT names
// one that doesn't exist, so a typo can't leave you measuring a broken app.

import type { Regression } from '@/lib/planted';
import { plantedRegressions } from '@/lib/planted';

let planted: readonly Regression[];
try {
  planted = plantedRegressions();
} catch (error) {
  console.error(`[shop] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

console.log(
  planted.length > 0
    ? `[shop] Planted regressions: ${planted.join(', ')}`
    : '[shop] No planted regressions.',
);

if (!process.env.DATABASE_URL) {
  console.warn('[shop] DATABASE_URL is not set, so pages will fail. See .env.example.');
}
