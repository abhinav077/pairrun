/**
 * How the app runs, from what detection found (spec A1). `pairrun init` asks where it can't
 * tell; a guessed setup (§13 A7) has nobody to ask and takes every default.
 */

import { ConfigError } from '../config-error.js';
import { isDevServer, type Detection } from './detect.js';
import { DATABASE_NAMES, DB_COMPOSE_PATH, type InitApp, type InitDatabase } from './templates.js';

/** Asks questions, or takes every default when there's nobody to ask. */
export class Prompt {
  constructor(readonly ask: ((question: string) => Promise<string>) | undefined) {}

  async text(question: string, fallback?: string): Promise<string | undefined> {
    if (this.ask === undefined) return fallback;
    const suffix = fallback === undefined ? '' : ` [${fallback}]`;
    const answer = (await this.ask(`${question}${suffix}: `)).trim();
    return answer === '' ? fallback : answer;
  }

  async yesNo(question: string, fallback: boolean): Promise<boolean> {
    if (this.ask === undefined) return fallback;
    const answer = (await this.ask(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `))
      .trim()
      .toLowerCase();
    if (answer === '') return fallback;
    return answer.startsWith('y');
  }

  async choice<T extends string>(question: string, options: readonly T[], fallback: T): Promise<T> {
    if (this.ask === undefined) return fallback;
    for (;;) {
      const answer = await this.text(question, fallback);
      const picked = options.find((option) => option === answer);
      if (picked !== undefined) return picked;
      const byNumber = options[Number(answer) - 1];
      if (byNumber !== undefined) return byNumber;
    }
  }
}

export async function chooseApp(
  detection: Detection,
  lhciStart: string | undefined,
  prompt: Prompt,
  said: string[],
): Promise<InitApp> {
  // The kind of database whose service in a Compose file is the app's.
  const kind =
    detection.postgres === undefined && detection.mysql !== undefined ? 'mysql' : 'postgres';
  const dbOnly = detection.compose.find(
    (file) => file[kind].length > 0 && file.appServices.length === 0 && file.prebuilt.length === 0,
  );
  const whole = detection.compose.find(
    (file) => file.appServices.length > 0 && file[kind].length > 0,
  );
  const composeApp = whole ?? detection.compose.find((file) => file.appServices.length > 0);
  let start = detection.start;
  if (start === undefined && lhciStart !== undefined && detection.noStart === undefined) {
    start = lhciStart;
    said.push(`app.start from Lighthouse CI's startServerCommand`);
    if (isDevServer(start)) {
      said.push('that command looks like a dev server: change it to the production server');
    }
  }

  // The app and its database are both in one Compose file, with no
  // database-only file for plain commands: Compose runs everything.
  const preferCompose =
    composeApp !== undefined &&
    (start === undefined || (dbOnly === undefined && whole !== undefined));
  if (composeApp !== undefined && preferCompose) {
    const service = composeApp.appServices[0];
    const useCompose =
      start === undefined ||
      (await prompt.yesNo(
        `${composeApp.file} runs the app (service ${service?.name ?? ''}) and its database. Run it with Docker Compose?`,
        true,
      ));
    if (useCompose && service !== undefined) {
      const port =
        service.port ??
        Number(
          await prompt.text(
            `Which port does the ${service.name} service listen on inside its container?`,
            '3000',
          ),
        );
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new ConfigError(`The port must be a whole number from 1 to 65535`);
      }
      const own = detection.inCompose?.(composeApp);
      if (own?.noStart !== undefined) {
        throw new ConfigError(`pairrun writes no setup that starts the app: ${own.noStart}`);
      }
      const { seed } = seedOf(detection);
      if (own?.foreign !== undefined && seed !== undefined) said.push(noSeed(own.foreign, seed));
      // Whatever detection made of the app, a database in its own Compose file is reset.
      const its = composeApp[kind].length > 0 ? kind : 'mysql';
      const database = composeApp[its][0];
      return {
        mode: 'compose',
        compose: composeApp.file,
        service: service.name,
        port,
        ...(database === undefined ? {} : { database: databaseOf(database, its, detection) }),
        ...(own?.foreign !== undefined || seed === undefined ? {} : { seed }),
        ...(own === undefined || own.unset.length === 0 ? {} : { unset: own.unset }),
      };
    }
  }

  if (detection.noStart !== undefined && prompt.ask === undefined) {
    throw new ConfigError(`pairrun writes no command that starts the app: ${detection.noStart}`);
  }
  start ??= await prompt.text(
    `${detection.noStart === undefined ? '' : `pairrun writes no command that starts the app: ${detection.noStart}.\n`}How do you start the built app? The command must make it listen on the port in $PORT`,
  );
  if (start === undefined || start === '') {
    throw new ConfigError(
      detection.below === undefined
        ? "pairrun couldn't work out how to start the app. Run init without --yes to answer, or write app.start in pairrun.yml"
        : `pairrun found nothing to start in this folder. ${detection.below}: run init in that folder`,
    );
  }
  // The app uses Postgres or MySQL but no Compose file runs one: init writes one (A1).
  const dbFile =
    dbOnly?.file ??
    (detection[kind] !== undefined && whole === undefined ? DB_COMPOSE_PATH : undefined);
  const dbService = dbOnly?.[kind][0] ?? (dbFile === DB_COMPOSE_PATH ? 'db' : undefined);
  if (dbFile === DB_COMPOSE_PATH) {
    said.push(
      `the app uses ${DATABASE_NAMES[detection.postgres === undefined ? (detection.mysql?.image ?? 'mysql') : 'postgres']} (${urlEnv(detection)}), so init wrote ${DB_COMPOSE_PATH} for it`,
    );
  }
  const { seed } = seedOf(detection);
  if (detection.foreignDatabase === true && seed !== undefined) {
    said.push(noSeed(detection.foreignReason, seed));
  } else if (detection.otherDatabase !== undefined) {
    said.push(
      `the app uses ${detection.otherDatabase}, and with plain commands pairrun starts only Postgres, MySQL and MariaDB. So both sides would share whatever one the app finds, like your own. Run the app and its database with Docker Compose instead (app.compose): each side then gets its own`,
    );
  }
  // Variables next to the main one get the same address, so the app has one database (§13 M36).
  const same = detection[kind] === undefined ? [] : (detection.sameAddress ?? []);
  const withAddress = (command: string): string =>
    same.length === 0
      ? command
      : `export ${same.map((name) => `${name}="$${urlEnv(detection)}"`).join(' ')} && ${command}`;
  const withSeed = detection.foreignDatabase !== true && seed !== undefined;
  return {
    mode: 'commands',
    ...(detection.build === undefined ? {} : { build: withAddress(detection.build) }),
    start: withAddress(start),
    ...(dbFile === undefined ? {} : { services: dbFile }),
    ...(dbService === undefined ? {} : { database: databaseOf(dbService, kind, detection) }),
    ...(withSeed ? { seed: withAddress(seed) } : {}),
    // Only the seed makes certain that the files are there to save.
    ...(withSeed && detection.sqlite !== undefined ? { sqlite: detection.sqlite } : {}),
    ...(detection.unset === undefined ? {} : { unset: detection.unset }),
  };
}

function databaseOf(
  service: string,
  kind: 'postgres' | 'mysql',
  detection: Detection,
): InitDatabase {
  const fromSpans = kind === 'postgres' && detection.postgres?.fromSpans === true;
  return {
    service,
    kind: kind === 'postgres' ? kind : (detection.mysql?.image ?? 'mysql'),
    urlEnv: urlEnv(detection),
    ...(fromSpans ? { fromSpans } : {}),
  };
}

function urlEnv(detection: Detection): string {
  return (detection.postgres ?? detection.mysql)?.urlEnv ?? 'DATABASE_URL';
}

/** The seed, after the migrations that create the tables (unless the seed already migrates). */
function seedOf(detection: Detection): { seed?: string } {
  const { migrate, seed } = detection;
  if (migrate === undefined || seed?.includes('migrat') === true) {
    return seed === undefined ? {} : { seed };
  }
  return { seed: seed === undefined ? migrate : `${migrate} && ${seed}` };
}

/** The comment and note that say why there is no seed command, and what it would have been. */
function noSeed(reason: string | undefined, seed: string): string {
  return reason === undefined
    ? `no app.seed: pairrun can't be sure the app uses the database pairrun starts, and this could change another one, like your own. Once the app reads its address from a variable, set it to: ${seed}`
    : `no app.seed: ${reason}. So this could change a database that isn't pairrun's, like your own. Once you are sure it can't, set app.seed to: ${seed}`;
}
