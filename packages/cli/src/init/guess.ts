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
import { detectProject, type Detection } from './detect.js';
import { MAX_PAGES, nextBasePath, nextPages } from './pages.js';
import { databaseCompose, DB_COMPOSE_PATH, renderConfig, type InitApp } from './templates.js';

/** Names in .env.example that say nothing about what the app needs to start. */
const NOT_NEEDED = new Set(['PORT', 'NODE_ENV', 'HOST', 'HOSTNAME']);

export async function guessSetup(input: GuessInput): Promise<GuessedSetup> {
  const { dir, configPath } = input;
  let detection = detectProject(dir);
  // The commands come from base's files but run the PR's scripts and code too (§13 M35, M36).
  if (detection.inCompose !== undefined && input.prDir !== undefined) {
    detection = withThePr(detection, detectProject(await input.prDir()));
  }
  const lhci = detection.lhci;
  let app: InitApp;
  const said: string[] = [];
  try {
    app = await chooseApp(detection, lhci?.startServerCommand, new Prompt(undefined), said);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    throw new ConfigError(
      `There is no ${configPath}, and pairrun couldn't work out how to start the app from the files next to where it would be. ` +
        (detection.noStart === undefined ? '' : `The reason: ${detection.noStart}. `) +
        (detection.below === undefined ? '' : `${detection.below}. `) +
        "Run `npx pairrun init` in the app's folder and commit what it writes. If the app is in a subfolder, set the workflow's config input to that folder's pairrun.yml (like apps/web/pairrun.yml)",
    );
  }

  // The command is made from base's files, but starts the PR's too: with what those bring, it could
  // reach a database that pairrun didn't start (spec §13 M35).
  if (detection.framework === 'Spring Boot' && input.prDir !== undefined) {
    const pr = detectProject(await input.prDir());
    const { mode } = app;
    const composeFile = app.mode === 'compose' ? app.compose : undefined;
    if (
      mode === 'commands'
        ? pr.foreignDatabase === true
        : !pr.compose.some(
            ({ file, appServices }) => file === composeFile && appServices.length > 0,
          )
    ) {
      throw new ConfigError(
        `There is no ${configPath}, and with this PR's files pairrun can't work out a safe way to start the app. The reason: ${pr.noStart ?? `${composeFile ?? 'the Compose file'} may name another database now`}. ` +
          "Run `npx pairrun init` in the app's folder and commit what it writes",
      );
    }
  }

  const next = detection.framework === 'Next.js';
  const basePath = next ? readBasePath(dir) : (detection.basePath ?? '');
  const { pages, newPages } = guessPages(input, lhci?.paths ?? [], next, basePath);
  // Next.js serves everything below its basePath, and answers 404 above it.
  const ready =
    detection.health === undefined ? pages[0] : `${next ? basePath : ''}${detection.health}`;
  const text = renderConfig({
    app,
    ready: ready ?? '/',
    flows: pages.map((url) => ({ url })),
    schedule: 'every-push',
    configPath,
    comments: [
      'Worked out by pairrun, since the repository has no pairrun.yml.',
      ...said.filter((line) => line.startsWith('no app.seed')),
    ],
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

/** What base's setup may do, once the PR's own files have been looked at in the same way. */
function withThePr(base: Detection, pr: Detection): Detection {
  const said = (reason: string): string => `with this PR's files, ${reason}`;
  const inCompose = base.inCompose;
  // The PR may read its address from a variable with another name: it gets the same address.
  const name = base.postgres?.urlEnv;
  const renamed = pr.postgres?.urlEnv;
  const same = new Set([...(base.sameAddress ?? []), ...(pr.sameAddress ?? [])]);
  if (name !== undefined && renamed !== undefined) same.add(renamed);
  same.delete(name ?? '');
  return {
    ...base,
    ...(base.foreignDatabase === true || pr.foreignDatabase !== true
      ? {}
      : { foreignDatabase: true, foreignReason: said(pr.foreignReason ?? 'that may be another') }),
    ...(base.noStart !== undefined || pr.noStart === undefined
      ? {}
      : { noStart: said(pr.noStart) }),
    unset: [...new Set([...(base.unset ?? []), ...(pr.unset ?? [])])].filter(
      (one) => !same.has(one) && one !== name,
    ),
    sameAddress: [...same].toSorted(),
    ...(inCompose === undefined
      ? {}
      : {
          inCompose: (file) => {
            const own = inCompose(file);
            const theirs = pr.inCompose?.(file);
            const foreign = own.foreign ?? (theirs?.foreign && said(theirs.foreign));
            const noStart = own.noStart ?? (theirs?.noStart && said(theirs.noStart));
            return {
              unset: [...new Set([...own.unset, ...(theirs?.unset ?? [])])],
              ...(foreign === undefined ? {} : { foreign }),
              ...(noStart === undefined ? {} : { noStart }),
            };
          },
        }),
  };
}

/** The pages to open: at most five that both commits have, and those only the PR has. */
function guessPages(
  input: GuessInput,
  lhciPaths: readonly string[],
  next: boolean,
  basePath: string,
): { readonly pages: readonly string[]; readonly newPages: readonly string[] } {
  if (lhciPaths.length > 0) return { pages: lhciPaths.slice(0, MAX_PAGES), newPages: [] };
  // Other apps have app/ and pages/ folders too, of components and anything else.
  if (!next) return { pages: [`${basePath}/`], newPages: [] };
  const base = nextPages(input.baseFiles, basePath);
  const pr = nextPages(input.prFiles, basePath);
  const both = base.filter((page) => pr.includes(page));
  return {
    pages: both.length === 0 ? [basePath === '' ? '/' : basePath] : both.slice(0, MAX_PAGES),
    newPages: pr.filter((page) => !base.includes(page)).slice(0, MAX_PAGES),
  };
}

function readBasePath(dir: string): string {
  const config = ['ts', 'js', 'mjs', 'mts', 'cjs']
    .map((extension) => join(dir, `next.config.${extension}`))
    .find((file) => existsSync(file));
  return config === undefined ? '' : nextBasePath(readFileSync(config, 'utf8'));
}
