// The planted regressions as real code changes, for comparing two git commits
// (`npm run plant -- <names>`). Each edit changes the lines a developer would
// have changed to cause the bug: flip a value, drop a guard, misspell a key.
// pairrun's cause finder (spec F2, F6) should name one of these lines.
//
// `PLANT` and `PLANTED_IN_CODE` switch the same bugs on without touching those
// lines, so a diff made with them only shows `planted.ts`.
//
// This file is also run directly by Node (its test), so it imports only types.

import type { Regression } from '../src/lib/planted.ts';

export interface Edit {
  /** The file, from the shop's folder. */
  readonly file: string;
  /** Text that must occur exactly once in the file. */
  readonly find: string;
  readonly replace: string;
}

export interface PlantInCode {
  readonly edits: readonly Edit[];
  /**
   * What pairrun should say, for the M9 demo: the file and the text of the line it should
   * name, and the label. `likely` when nothing the browser records passes through the
   * changed line itself (a value read once, a server file).
   */
  readonly expect: {
    readonly file: string;
    readonly line: string;
    readonly label: 'in your diff' | 'called from your diff' | 'likely';
  };
}

export const PLANTS_IN_CODE: Readonly<Partial<Record<Regression, PlantInCode>>> = {
  'slow-image': {
    edits: [
      {
        file: 'src/app/page.tsx',
        find: "import { isPlanted } from '@/lib/planted';\n",
        replace: '',
      },
      {
        file: 'src/app/page.tsx',
        find: "heroImageUrl({ original: isPlanted('slow-image') })",
        replace: 'heroImageUrl({ original: true })',
      },
      {
        file: 'src/app/products/[slug]/page.tsx',
        find: "import { isPlanted } from '@/lib/planted';\n",
        replace: '',
      },
      {
        file: 'src/app/products/[slug]/page.tsx',
        find: "{ original: isPlanted('slow-image') }",
        replace: '{ original: true }',
      },
    ],
    expect: {
      file: 'src/app/page.tsx',
      line: 'heroImageUrl({ original: true })',
      label: 'likely',
    },
  },
  'layout-shift': {
    edits: [
      {
        file: 'src/components/PromoBanner.tsx',
        find: "\nimport { usePlanted } from '@/lib/planted-client';\n",
        replace: '',
      },
      {
        file: 'src/components/PromoBanner.tsx',
        find: "  const shiftsLayout = usePlanted('layout-shift');\n",
        replace: '',
      },
      {
        file: 'src/components/PromoBanner.tsx',
        find: 'if (shiftsLayout && promo === null) return null;',
        replace: 'if (promo === null) return null;',
      },
    ],
    expect: {
      file: 'src/components/PromoBanner.tsx',
      line: 'if (promo === null) return null;',
      label: 'likely',
    },
  },
  'duplicate-request': {
    edits: [
      {
        file: 'src/components/CartLink.tsx',
        find: "import { usePlanted } from '@/lib/planted-client';\n",
        replace: '',
      },
      {
        file: 'src/components/CartLink.tsx',
        find: "useOwnCartCount(usePlanted('duplicate-request'))",
        replace: 'useOwnCartCount(true)',
      },
    ],
    expect: {
      file: 'src/components/CartLink.tsx',
      line: 'useOwnCartCount(true)',
      label: 'likely',
    },
  },
  'n-plus-one': {
    edits: [
      {
        file: 'src/lib/catalog.ts',
        find: "import { isPlanted } from '@/lib/planted';\n",
        replace: '',
      },
      {
        file: 'src/lib/catalog.ts',
        // The one-query version below stays, unreachable, as a quick edit would leave it.
        find: "if (isPlanted('n-plus-one')) return ratingsOneByOne(productIds);",
        replace: 'return ratingsOneByOne(productIds);',
      },
    ],
    expect: {
      file: 'src/lib/catalog.ts',
      line: 'return ratingsOneByOne(productIds);',
      label: 'likely',
    },
  },
  'console-error': {
    edits: [
      {
        file: 'src/components/ViewTracker.tsx',
        find: ": (localStorage.getItem(STORAGE_KEY) ?? '[]');",
        replace: ": (localStorage.getItem(STORAGE_KEY) ?? '');",
      },
    ],
    expect: {
      file: 'src/components/ViewTracker.tsx',
      line: "(localStorage.getItem(STORAGE_KEY) ?? '')",
      label: 'in your diff',
    },
  },
  'uncaught-error': {
    edits: [
      {
        file: 'src/components/ViewTracker.tsx',
        find: "        window.analytics?.track('product_viewed', { productId });",
        replace: "        window.analytics!.track('product_viewed', { productId });",
      },
    ],
    expect: {
      file: 'src/components/ViewTracker.tsx',
      line: "window.analytics!.track('product_viewed', { productId });",
      label: 'in your diff',
    },
  },
  'memory-leak': {
    edits: [
      {
        file: 'src/components/ProductGallery.tsx',
        find: "\nimport { usePlanted } from '@/lib/planted-client';\n",
        replace: '',
      },
      {
        file: 'src/components/ProductGallery.tsx',
        find: "const leaks = usePlanted('memory-leak');",
        replace: 'const leaks = true;',
      },
    ],
    // Since M24 the cause comes from the function that allocated what stayed; the build
    // puts the effect, its tiles and this line in one function, so the line is in it.
    expect: {
      file: 'src/components/ProductGallery.tsx',
      line: 'const leaks = true;',
      label: 'in your diff',
    },
  },
  'third-party-script': {
    edits: [
      {
        file: 'src/app/layout.tsx',
        find: "import { isPlanted, plantedRegressions } from '@/lib/planted';",
        replace: "import { plantedRegressions } from '@/lib/planted';",
      },
      {
        file: 'src/app/layout.tsx',
        find: '        {isPlanted(\'third-party-script\') && (\n          <script async src="https://cdn.chat-widget.example/loader.js" />\n        )}\n',
        replace: '        <script async src="https://cdn.chat-widget.example/loader.js" />\n',
      },
    ],
    expect: {
      file: 'src/app/layout.tsx',
      line: '<script async src="https://cdn.chat-widget.example/loader.js" />',
      label: 'in your diff',
    },
  },
};

/** Applies edits in order to one file's text. Throws unless each `find` occurs exactly once. */
export function applyEdits(text: string, edits: readonly Edit[]): string {
  let result = text;
  for (const edit of edits) {
    const first = result.indexOf(edit.find);
    if (first < 0 || result.indexOf(edit.find, first + 1) >= 0) {
      throw new Error(
        `${edit.file}: expected exactly one ${JSON.stringify(edit.find.slice(0, 60))}`,
      );
    }
    result = result.slice(0, first) + edit.replace + result.slice(first + edit.find.length);
  }
  return result;
}
