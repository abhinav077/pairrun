// @ts-check
import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  // The example shop has its own ESLint config and dependencies (examples/shop).
  {
    ignores: [
      '**/dist/',
      '**/.venv/',
      '**/vendor/',
      '**/target/',
      '.npm-package/',
      '**/coverage/',
      '**/*.tsbuildinfo',
      'examples/shop/',
      'notes/',
      'notes-v1/',
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['vitest.config.ts', 'examples/*/*.ts'],
          // The examples' flows: about two dozen small files, so the default limit of 8 is too low.
          maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 40,
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
