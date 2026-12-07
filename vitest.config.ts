import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Import workspace packages from their TypeScript source (the "source"
  // export condition), so tests never need a build first.
  resolve: { conditions: ['source'] },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    include: ['packages/*/src/**/*.test.ts'],
  },
});
