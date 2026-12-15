/**
 * The `test.use` options a flow may set (spec B1d): which ones reach the run's
 * browser context, which ones pairrun ignores because it has its own, and which
 * ones it refuses because they would change what's measured or which browser
 * measures it.
 */

import type { BrowserContext, BrowserContextOptions } from '@playwright/test';

/** Saved browser state: cookies and local storage, as Playwright's `storageState()` returns it. */
export type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

/**
 * Browser context options that go to every run of the flow, on both sides, as
 * they are. Playwright's own option fixtures of the same names.
 */
export const CONTEXT_OPTIONS = [
  'viewport',
  'screen',
  'deviceScaleFactor',
  'isMobile',
  'hasTouch',
  'userAgent',
  'locale',
  'timezoneId',
  'geolocation',
  'permissions',
  'colorScheme',
  'reducedMotion',
  'forcedColors',
  'contrast',
  'extraHTTPHeaders',
  'httpCredentials',
  'ignoreHTTPSErrors',
  'bypassCSP',
  'acceptDownloads',
  'serviceWorkers',
] as const;

type ContextOptionName = (typeof CONTEXT_OPTIONS)[number];

/** Options pairrun accepts and leaves alone: it saves its own traces and screenshots, headless. */
export const IGNORED_OPTIONS: Readonly<Record<string, string>> = {
  trace: 'pairrun saves its own traces of the diagnostic runs',
  video: 'pairrun records no video; it saves screenshots and traces',
  screenshot: 'pairrun saves its own screenshot of a failed run',
  headless: 'pairrun always runs Chrome headless',
};

/** Options pairrun refuses, with the reason it gives. */
export const REFUSED_OPTIONS: Readonly<Record<string, string>> = {
  javaScriptEnabled: "turning JavaScript off changes what's measured",
  offline: "an offline page changes what's measured",
  proxy: "a proxy changes what's measured (and pairrun keeps other sites out itself)",
  launchOptions: 'the browser is launched by pairrun, the same way for every run',
  connectOptions: 'pairrun runs its own browser on the machine it measures',
  channel: 'the browser is chosen by pairrun, the same for both sides',
  baseURL: 'pairrun points every flow at the copy of the app it is measuring',
  contextOptions: 'list the options directly in test.use, so pairrun can check each one',
  clientCertificates: "pairrun doesn't pass client certificates yet",
};

/** What a flow's `test.use` calls add up to, checked. Every field is optional. */
export interface FlowUse {
  readonly storageState?: StorageState;
  /** Supported context options (viewport, locale…), passed to the run's browser context. */
  readonly contextOptions?: Readonly<Partial<Pick<BrowserContextOptions, ContextOptionName>>>;
  /** For `getByTestId` during this flow's runs (else pairrun.yml's `test_id_attribute`). */
  readonly testIdAttribute?: string;
  /** The context's default timeout for actions, in ms (0: pairrun's own). */
  readonly actionTimeout?: number;
  /** The context's default timeout for navigations, in ms (0: pairrun's own). */
  readonly navigationTimeout?: number;
  /** Values for `option: true` fixtures of `test.extend`, by name. */
  readonly fixtureOptions?: Readonly<Record<string, unknown>>;
}

/** One option set by test.use, and where. */
export interface UseEntry {
  readonly value: unknown;
  readonly where: string;
}

/** Something about an option: refused (a problem) or left alone (a note). */
export interface OptionIssue {
  readonly kind: 'problem' | 'note';
  readonly message: string;
}

/**
 * Checks one `test.use` key as it's set. Returns a problem for a refused or
 * unknown option, a note for an ignored one, nothing when it's fine.
 * `isFixtureOption` says whether a `test.extend` option fixture has this name.
 */
export function checkOption(
  key: string,
  value: unknown,
  isFixtureOption: (name: string) => boolean,
): OptionIssue | undefined {
  if (isFixtureOption(key)) return undefined;
  if ((CONTEXT_OPTIONS as readonly string[]).includes(key)) return undefined;
  if (key === 'storageState') {
    if (typeof value === 'string') {
      return {
        kind: 'problem',
        message: `test.use({ storageState: '${value}' }) uses a file, which pairrun can't read yet. Give the state inline, or let pairrun.yml's auth.setup log in.`,
      };
    }
    const state = value as { cookies?: unknown; origins?: unknown } | null | undefined;
    if (value === undefined) return undefined;
    if (
      typeof state !== 'object' ||
      state === null ||
      !Array.isArray(state.cookies) ||
      !Array.isArray(state.origins)
    ) {
      return {
        kind: 'problem',
        message: 'test.use({ storageState }) needs { cookies: [...], origins: [...] }.',
      };
    }
    return undefined;
  }
  if (key === 'testIdAttribute') {
    if (value === undefined || (typeof value === 'string' && /^[\w:-]+$/.test(value))) {
      return undefined;
    }
    return {
      kind: 'problem',
      message: `test.use({ testIdAttribute }) needs an attribute name (letters, digits, -, _, :), not ${JSON.stringify(value)}.`,
    };
  }
  if (key === 'actionTimeout' || key === 'navigationTimeout') {
    if (value === undefined || (typeof value === 'number' && value >= 0)) return undefined;
    return { kind: 'problem', message: `test.use({ ${key} }) needs a number of milliseconds.` };
  }
  if (key === 'browserName' || key === 'defaultBrowserType') {
    if (value === undefined || value === 'chromium') return undefined;
    return {
      kind: 'problem',
      message: `test.use({ ${key}: ${JSON.stringify(value)} }) isn't supported: pairrun measures with Chrome only, the same browser on both sides.`,
    };
  }
  const ignored = IGNORED_OPTIONS[key];
  if (ignored !== undefined) {
    return { kind: 'note', message: `test.use({ ${key} }) is ignored: ${ignored}.` };
  }
  const refused = REFUSED_OPTIONS[key];
  if (refused !== undefined) {
    return { kind: 'problem', message: `test.use({ ${key} }) isn't supported: ${refused}.` };
  }
  return {
    kind: 'problem',
    message: `test.use({ ${key} }) isn't an option pairrun knows. Playwright's context options (viewport, locale, colorScheme…) and test.extend options are; see guide/flows.md.`,
  };
}

/** The flow's options from its merged `test.use` values (innermost wins), already checked. */
export function flowUse(
  merged: ReadonlyMap<string, unknown>,
  isFixtureOption: (name: string) => boolean,
): FlowUse {
  const contextOptions: Record<string, unknown> = {};
  const fixtureOptions: Record<string, unknown> = {};
  const use: {
    storageState?: StorageState;
    contextOptions?: Record<string, unknown>;
    testIdAttribute?: string;
    actionTimeout?: number;
    navigationTimeout?: number;
    fixtureOptions?: Record<string, unknown>;
  } = {};
  for (const [key, value] of merged) {
    if (value === undefined) continue;
    if (isFixtureOption(key)) fixtureOptions[key] = value;
    else if ((CONTEXT_OPTIONS as readonly string[]).includes(key)) contextOptions[key] = value;
    else if (key === 'storageState') use.storageState = value as StorageState;
    else if (key === 'testIdAttribute') use.testIdAttribute = value as string;
    else if (key === 'actionTimeout') use.actionTimeout = value as number;
    else if (key === 'navigationTimeout') use.navigationTimeout = value as number;
  }
  if (Object.keys(contextOptions).length > 0) use.contextOptions = contextOptions;
  if (Object.keys(fixtureOptions).length > 0) use.fixtureOptions = fixtureOptions;
  return use;
}

/**
 * The value an option fixture has in a flow (`({ viewport }) => …`): what
 * test.use set, or Playwright's default.
 */
export function optionValue(use: FlowUse, name: string): unknown {
  const fromContext = (use.contextOptions as Record<string, unknown> | undefined)?.[name];
  if (fromContext !== undefined) return fromContext;
  switch (name) {
    case 'storageState':
      return use.storageState;
    case 'testIdAttribute':
      return use.testIdAttribute;
    case 'actionTimeout':
      return use.actionTimeout ?? 0;
    case 'navigationTimeout':
      return use.navigationTimeout ?? 0;
    default:
      return OPTION_DEFAULTS[name];
  }
}

/** Playwright's defaults for its option fixtures, where it has a fixed one. */
const OPTION_DEFAULTS: Readonly<Record<string, unknown>> = {
  viewport: { width: 1280, height: 720 },
  isMobile: false,
  hasTouch: false,
  locale: 'en-US',
  colorScheme: 'light',
  reducedMotion: 'no-preference',
  forcedColors: 'none',
  contrast: 'no-preference',
  ignoreHTTPSErrors: false,
  bypassCSP: false,
  acceptDownloads: true,
  serviceWorkers: 'allow',
  javaScriptEnabled: true,
  offline: false,
  headless: true,
  browserName: 'chromium',
  defaultBrowserType: 'chromium',
  video: 'off',
  trace: 'off',
  screenshot: 'off',
};

/** Every name an option fixture can have in a flow, for the fixture resolver. */
export const OPTION_FIXTURES: readonly string[] = [
  ...CONTEXT_OPTIONS,
  'storageState',
  'testIdAttribute',
  'actionTimeout',
  'navigationTimeout',
  'javaScriptEnabled',
  'offline',
  'headless',
  'video',
  'trace',
  'screenshot',
];

/**
 * The options a run opens its browser context with: the flow's context options,
 * the side's address, and its own storage state or else the saved login (B3).
 */
export function runContextOptions(
  use: FlowUse,
  baseURL: string,
  savedLogin: StorageState | undefined,
): BrowserContextOptions {
  const storageState = use.storageState ?? savedLogin;
  return {
    ...use.contextOptions,
    baseURL,
    ...(storageState === undefined ? {} : { storageState }),
  };
}

/** The flow's own timeouts (B1d) where it set them, else pairrun's `actionMs`. */
export function applyTimeouts(context: BrowserContext, use: FlowUse, actionMs: number): void {
  context.setDefaultTimeout(
    use.actionTimeout === undefined || use.actionTimeout === 0 ? actionMs : use.actionTimeout,
  );
  if (use.navigationTimeout !== undefined && use.navigationTimeout > 0) {
    context.setDefaultNavigationTimeout(use.navigationTimeout);
  }
}
