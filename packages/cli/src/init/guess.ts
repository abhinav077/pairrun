/**
 * A setup worked out at run time, for a repository with no pairrun.yml (spec §13 A7): the same
 * detection and the same template as `pairrun init`, with nobody to ask. The text is parsed
 * like any pairrun.yml, so what the comment shows is exactly what was used.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseConfig } from '@pairrun/config';
import type { GuessedSetup, GuessInput } from '@pairrun/runner';

import { ConfigError } from '../config-error.js';
import { chooseApp, Prompt } from './choose-app.js';
import { detectProject } from './detect.js';
import { MAX_PAGES, nextBasePath, nextPages } from './pages.js';
import { databaseCompose, DB_COMPOSE_PATH, renderConfig, type InitApp } from './templates.js';

/** Names in .env.example that say nothing about what the app needs to start. */
const NOT_NEEDED = new Set(['PORT', 'NODE_ENV', 'HOST', 'HOSTNAME']);

export async function guessSetup(input: GuessInput): Promise<GuessedSetup> {
  const { dir, configPath } = input;
  const detection = detectProject(dir);
  const lhci = detection.lhci;
  let app: InitApp;
  try {
    app = await chooseApp(detection, lhci?.startServerCommand, new Prompt(undefined), []);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    throw new ConfigError(
      `There is no ${configPath}, and pairrun couldn't work out how to start the app from the files next to where it would be. ` +
        "Run `npx pairrun init` in the app's folder and commit what it writes. If the app is in a subfolder, set the workflow's config input to that folder's pairrun.yml (like apps/web/pairrun.yml)",
    );
  }

  const { pages, newPages } = guessPages(input, lhci?.paths ?? []);
  const text = renderConfig({
    app,
    ready: detection.health ?? '/',
    flows: pages.map((url) => ({ url })),
    schedule: 'every-push',
    configPath,
    comments: ['', 'Worked out by pairrun, since the repository has no pairrun.yml.', ''],
  });
  const needsDatabaseFile =
    app.mode === 'commands' &&
    app.services === DB_COMPOSE_PATH &&
    !existsSync(join(dir, DB_COMPOSE_PATH));
  return {
    config: parseConfig(text, configPath),
    text,
    ...(detection.framework === undefined ? {} : { framework: detection.framework }),
    pages,
    newPages,
    envExample: detection.envExample.filter((name) => !NOT_NEEDED.has(name)),
    files: needsDatabaseFile ? [{ path: DB_COMPOSE_PATH, text: databaseCompose() }] : [],
  };
}

/** The pages to open: at most five that both commits have, and those only the PR has. */
function guessPages(
  input: GuessInput,
  lhciPaths: readonly string[],
): { readonly pages: readonly string[]; readonly newPages: readonly string[] } {
  if (lhciPaths.length > 0) return { pages: lhciPaths.slice(0, MAX_PAGES), newPages: [] };
  const config = ['ts', 'js', 'mjs', 'mts', 'cjs']
    .map((extension) => join(input.dir, `next.config.${extension}`))
    .find((file) => existsSync(file));
  // Without next.config, an app/ folder may be anything (Rails has one): only Next.js apps
  // have page files in it, and nextPages asks for those.
  const basePath = config === undefined ? '' : nextBasePath(readFileSync(config, 'utf8'));
  const base = nextPages(input.baseFiles, basePath);
  const pr = nextPages(input.prFiles, basePath);
  const both = base.filter((page) => pr.includes(page));
  return {
    pages: both.length === 0 ? [basePath === '' ? '/' : basePath] : both.slice(0, MAX_PAGES),
    newPages: pr.filter((page) => !base.includes(page)).slice(0, MAX_PAGES),
  };
}
