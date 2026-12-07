import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';
import { defineConfig, globalIgnores } from 'eslint/config';

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // Images come from the shop's own /images route, so the example controls
      // exactly how many bytes each one is (see src/app/images). next/image
      // would resize and re-encode them.
      '@next/next/no-img-element': 'off',
    },
  },
  globalIgnores(['.next/**', 'next-env.d.ts', 'test-results/**', 'playwright-report/**']),
]);
