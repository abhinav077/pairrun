/**
 * What `pairrun init` can work out about a Spring Boot app (spec §13 M35): a Maven or Gradle build
 * with a class that starts Spring Boot. Reads files only; runs nothing.
 */

import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';

import { type ComposeInfo, composeServices, HEALTH_PATHS, type OtherStack } from './detect.js';
import { isRecord, listFiles, readText } from './files.js';
import {
  isExecutable,
  readBuild,
  readSource,
  sourceFilesOf,
  type SpringBuild,
  springApps,
} from './spring-build.js';
import {
  ADDRESSES,
  namedStores,
  otherStores,
  propertySources,
  wayElsewhere,
} from './spring-safety.js';
import {
  Effective,
  plainKey,
  readSettings,
  resourceExists,
  type SpringSettings,
} from './spring-settings.js';

/** Variables of a shell or workflow that win over the app's settings, or over pairrun's. */
const UNSET = ['SPRING*', 'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS'];

/** What a started app adds to Boot's own address for a database in memory. */
const IN_MEMORY: Readonly<Record<string, string>> = {
  'com.h2database:h2': 'jdbc:h2:mem:pairrun;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE',
  'org.hsqldb:hsqldb': 'jdbc:hsqldb:mem:pairrun',
  'org.apache.derby:derby': 'jdbc:derby:memory:pairrun;create=true',
};

/** JDBC drivers of databases on a server, other than Postgres. */
const OTHER_DRIVERS: readonly (readonly [RegExp, string])[] = [
  [/^(com\.mysql:|mysql:|org\.mariadb\.jdbc:)/, 'MySQL'],
  [/^com\.microsoft\.sqlserver:/, 'SQL Server'],
  [/^com\.oracle\.database\.jdbc:/, 'Oracle'],
  [
    /^(com\.ibm\.db2|com\.sap\.cloud\.db\.jdbc|org\.firebirdsql\.jdbc|com\.clickhouse|net\.snowflake|org\.duckdb):/,
    'another database',
  ],
];

const USES_SQL =
  /spring-boot-starter-(data-jpa|data-jdbc|jdbc|jooq|flyway|liquibase|batch|quartz)|mybatis|:spring-jdbc$|:hibernate-core$|:flyway-core$|:liquibase-core$|:jooq$|:exposed-/;

export function isSpring(dir: string): boolean {
  return springApps(dir).length > 0;
}

/** Whether the app is this folder itself, not one below it. */
export function isSpringApp(dir: string): boolean {
  return springApps(dir)[0] === dir;
}

export interface SpringApp {
  readonly stack: OtherStack;
  readonly compose: readonly ComposeInfo[];
  readonly envExample: readonly string[];
}

export function springApp(
  dir: string,
  compose: readonly ComposeInfo[],
  hasPackageJson: boolean,
  notes: string[],
): SpringApp {
  const apps = springApps(dir);
  const [app = dir] = apps;
  if (apps.length > 1) {
    const names = apps.map((path) => relative(dir, path)).join(', ');
    return {
      stack: {
        framework: 'Spring Boot',
        noStart: `this folder has several Spring Boot apps (${names}). Run init in the folder of the one your users open`,
      },
      compose: [],
      envExample: [],
    };
  }
  const build = readBuild(app);
  const settings = readSettings(app, build.parts, dir, propertySources(build));
  // JHipster's build writes the profile into the settings; pairrun builds with -Pprod.
  const effective = new Effective(
    settings,
    existsSync(join(app, '.yo-rc.json')) ? { SPRING_PROFILES_ACTIVE: 'prod' } : {},
  );
  const has = (pattern: RegExp): boolean =>
    build.dependencies.some(({ group, name }) => pattern.test(`${group}:${name}`));
  const database = findDatabase(build, effective, has);
  const elsewhere = wayElsewhere(build, settings, dir);
  const known = otherStores(build.dependencies);
  const stores = known.length > 0 ? known : namedStores(settings);
  const reason = foreignReason(database, elsewhere, stores, effective, settings);

  const usable = compose.filter((file) =>
    file.appServices.length === 0
      ? database.kind === 'postgres'
      : composeIsOwn(dir, file, build, settings, elsewhere),
  );
  const context = contextPath(effective);
  const health = healthPath(build, effective, settings, has, context);
  const tracing = hasTracingFile(build);
  const foreign = reason !== undefined;

  buildNotes(build, dir, hasPackageJson, has, notes);
  if (!foreign) {
    databaseNotes(database, build, effective, has, notes);
    if (database.kind !== 'none') {
      notes.push(
        "Spring Boot: look at app.start before the first run. pairrun found no other database in the settings, the build or the code, but code can open a connection in a way it doesn't know (guide/spring.md)",
      );
    }
  }
  pageNotes(build, notes);
  if (!tracing) {
    notes.push(
      has(/webflux/) && !has(/starter-web(mvc)?$/)
        ? "Spring Boot: the guide's Tracing.java is for Spring MVC, so pairrun can't name the line behind a WebFlux app's queries"
        : `Spring Boot: ${database.kind === 'postgres' ? 'pairrun counts Postgres queries without any setup. To name the line behind each one' : 'to have pairrun count the queries and name the line behind each one'}, copy the guide's Tracing.java into the app (guide/spring.md)`,
    );
  }

  return {
    stack: {
      framework: 'Spring Boot',
      ...(build.unseen === undefined && !(elsewhere ?? '').includes('during the build')
        ? { build: buildCommand(build, dir) }
        : {}),
      ...(foreign
        ? {
            foreignDatabase: true,
            noStart: `pairrun can't be sure the app uses only databases pairrun starts, and a Spring Boot app changes its tables as soon as it starts: ${reason}. What to change is in guide/spring.md ("Which database the app uses"). The command to add yourself once that's settled: SERVER_PORT=$PORT java -jar ${jarPath(build, dir)}`,
          }
        : {
            start: [
              ...startVariables(app, database, settings, effective, has),
              'java -jar',
              jarPath(build, dir),
            ].join(' '),
            startFrom: 'the jar that the build makes, as in production',
          }),
      unset: UNSET,
      ...(database.kind === 'postgres'
        ? { postgres: { urlEnv: 'SPRING_DATASOURCE_URL', ...(tracing ? { fromSpans: true } : {}) } }
        : {}),
      ...(foreign ? {} : seedOf(app, dir, database)),
      ...(health === undefined ? {} : { health }),
      ...(context === '' ? {} : { basePath: context }),
    },
    compose: usable,
    envExample: neededNames(settings, effective),
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function buildCommand(build: SpringBuild, dir: string): string {
  const { root, app, tool } = build;
  const part = relative(root, app).split('\\').join('/');
  const jhipster = existsSync(join(app, '.yo-rc.json')) ? ' -Pprod' : '';
  const wrapper = tool === 'maven' ? 'mvnw' : 'gradlew';
  const run = !existsSync(join(root, wrapper))
    ? tool === 'maven'
      ? 'mvn'
      : 'gradle'
    : isExecutable(join(root, wrapper))
      ? `./${wrapper}`
      : `sh ./${wrapper}`;
  const command =
    tool === 'maven'
      ? `${run} --batch-mode --no-transfer-progress${jhipster}${part === '' ? '' : ` --projects ${quoted(part)} --also-make`} package -DskipTests`
      : // No daemon: it would stay behind after the build.
        `${run} --no-daemon${jhipster} ${quoted(`${part === '' ? '' : `:${build.project ?? part.replaceAll('/', ':')}:`}${build.war ? 'bootWar' : 'bootJar'}`)}`;
  const from = relative(dir, root).split('\\').join('/');
  return from === '' ? command : `(cd ${quoted(from)} && ${command})`;
}

/** The build runs in a fresh checkout, so its folder has the one jar. */
function jarPath(build: SpringBuild, dir: string): string {
  const folder = join(relative(dir, build.app), build.tool === 'maven' ? 'target' : 'build/libs')
    .split('\\')
    .join('/');
  const jars = `${quoted(folder)}/${classifier(build)}.${build.war ? 'war' : 'jar'}`;
  // Those with the sources or the Javadoc lie next to it, and `java -jar` takes the first.
  const others =
    build.tool === 'maven' &&
    jars.endsWith('*.jar') &&
    build.files.some(({ text }) =>
      /maven-(source|javadoc|shade|assembly)-plugin|<goal>\s*test-jar/.test(text),
    );
  return others
    ? `"$(ls ${jars} | grep -Ev -e '-(sources|javadoc|tests|test-sources|test-javadoc|plain)\\.jar$')"`
    : jars;
}

/** `*`, or `*-exec` when Spring's plugin leaves the plain jar next to its own. */
function classifier(build: SpringBuild): string {
  const plugin = build.files
    .flatMap(({ text }) =>
      [...text.matchAll(/<plugin>[\s\S]*?<\/plugin>/g)].map(([found]) => found),
    )
    .find((text) => text.includes('spring-boot-maven-plugin') && text.includes('<classifier>'));
  const name = /<classifier>\s*([\w.-]+)/.exec(plugin ?? '')?.[1];
  return name === undefined ? '*' : `*-${name}`;
}

function quoted(text: string): string {
  return /^[\w./:-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

function startVariables(
  app: string,
  database: Database,
  settings: SpringSettings,
  effective: Effective,
  has: (pattern: RegExp) => boolean,
): string[] {
  const any = (pattern: RegExp): boolean => settings.all.some(({ key }) => pattern.test(key));
  const own: string[] = ['SERVER_PORT=$PORT'];
  // On a port of its own both copies would want the same one.
  if (any(/^management\.server\.port$/)) own.push('MANAGEMENT_SERVER_PORT=$PORT');
  // pairrun opens http://localhost.
  if (any(/^server\.ssl\./)) own.push('SERVER_SSL_ENABLED=false');
  for (const [key, name] of [
    ['server.servlet.session.cookie.secure', 'SERVER_SERVLET_SESSION_COOKIE_SECURE'],
    ['server.reactive.session.cookie.secure', 'SERVER_REACTIVE_SESSION_COOKIE_SECURE'],
  ] as const) {
    if (settings.all.some((one) => one.key === key && one.value !== 'false'))
      own.push(`${name}=false`);
  }
  if (database.kind === 'none' || database.kind === 'other') return own;
  const address =
    database.kind === 'postgres' ? '"${SPRING_DATASOURCE_URL:?}"' : `'${database.url}'`;
  // With `:?` the shell stops when pairrun gave no address, so the settings' own is never used.
  own.push(`SPRING_DATASOURCE_URL=${address}`);
  // It would start or join the developer's own containers, and use their database.
  if (has(/:spring-boot-docker-compose$/)) own.push('SPRING_DOCKER_COMPOSE_ENABLED=false');
  // Always, whatever the files say: one that they don't show can come from code or a library.
  // Spring fills in the name of a setting itself; a missing address must stop the shell, though.
  const same = database.kind === 'postgres' ? address : "'${spring.datasource.url}'";
  for (const name of Object.values(ADDRESSES)) own.push(`${name}=${same}`);
  if (/^'jdbc:(h2|hsqldb|derby)/.test(address)) {
    // Only Postgres's address has the user in it. The first connection to a new database makes its
    // user, and Spring fills these in with the app's own.
    for (const library of ['FLYWAY', 'LIQUIBASE']) {
      if (!has(new RegExp(library.toLowerCase()))) continue;
      own.push(
        `SPRING_${library}_USER='\${spring.datasource.hikari.username:\${spring.datasource.username:sa}}'`,
        `SPRING_${library}_PASSWORD='\${spring.datasource.hikari.password:\${spring.datasource.password:}}'`,
      );
    }
  }
  for (const [key, name] of [
    ['spring.datasource.driverclassname', 'SPRING_DATASOURCE_DRIVERCLASSNAME'],
    ['spring.datasource.hikari.driverclassname', 'SPRING_DATASOURCE_HIKARI_DRIVERCLASSNAME'],
    ['spring.flyway.driverclassname', 'SPRING_FLYWAY_DRIVERCLASSNAME'],
    ['spring.liquibase.driverclassname', 'SPRING_LIQUIBASE_DRIVERCLASSNAME'],
  ] as const) {
    if (settings.all.some((one) => one.key === key && one.value !== database.driver)) {
      own.push(`${name}=${database.driver}`);
    }
  }
  // In an empty database nothing else makes the tables.
  if (needsTables(app, database, effective, has)) own.push('SPRING_JPA_HIBERNATE_DDL_AUTO=update');
  return own;
}

function needsTables(
  app: string,
  database: Database,
  effective: Effective,
  has: (pattern: RegExp) => boolean,
): boolean {
  return (
    database.kind === 'postgres' &&
    has(/data-jpa$|:hibernate-core$/) &&
    !has(/flyway|liquibase/) &&
    // With `always`, schema.sql makes them, or files that the settings name.
    !(
      effective.value('spring.sql.init.mode') === 'always' &&
      (resourceExists(app, 'schema.sql') || effective.has('spring.sql.init.schemalocations'))
    ) &&
    !effective.has('spring.jpa.properties.hibernate.hbm2ddl.auto') &&
    ['', 'none', 'validate'].includes(effective.value('spring.jpa.hibernate.ddlauto') ?? '')
  );
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

type Database =
  | { readonly kind: 'postgres'; readonly driver: string }
  /** In the app's memory, or a file in its folder: a new one for each side. */
  | { readonly kind: 'memory' | 'file'; readonly driver: string; readonly url: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'other'; readonly what: string };

function findDatabase(
  build: SpringBuild,
  effective: Effective,
  has: (pattern: RegExp) => boolean,
): Database {
  const postgres = has(/^org\.postgresql:postgresql$/);
  const embedded = Object.entries(IN_MEMORY).find(([name]) =>
    has(new RegExp(`^${name.replaceAll('.', '\\.')}$`)),
  );
  const others = OTHER_DRIVERS.flatMap(([pattern, what]) => (has(pattern) ? [what] : []));
  const sqlite = has(/sqlite-jdbc/);
  const key = 'spring.datasource.url';
  const url = effective.value(key);
  const own = { kind: 'postgres', driver: 'org.postgresql.Driver' } as const;

  if (url !== undefined && url !== '') {
    if (/^jdbc:(\w+(-\w+)*:)*postgresql:/.test(url)) {
      return postgres
        ? own
        : { kind: 'other', what: 'the app has no Postgres driver for its address' };
    }
    const driver = DRIVERS.find(([pattern]) => pattern.test(url))?.[1];
    const plain = /^[\w:;=./,?&$ ()*+-]+$/.test(url) && !/\bINIT\s*=/i.test(url);
    if (driver !== undefined && /^jdbc:(h2:mem|hsqldb:mem|derby:memory):/.test(url)) {
      return plain
        ? { kind: 'memory', driver, url }
        : { kind: 'other', what: "its in-memory database's address runs commands" };
    }
    // SQLite makes a new one for every connection: one for Flyway, and another for the app.
    if (/^jdbc:sqlite::memory:$/.test(url)) {
      return has(/flyway|liquibase/)
        ? {
            kind: 'other',
            what: `its database (${url}) is a new, empty one for each connection, so the tables would be made in one and looked for in another. Give it a file in the app's folder`,
          }
        : { kind: 'memory', driver: 'org.sqlite.JDBC', url };
    }
    if (driver !== undefined) {
      return plain && isOwnFile(url)
        ? { kind: 'file', driver, url }
        : {
            kind: 'other',
            what: `its database is a file outside the app's folder, or on a server (${url.split(/[;?]/)[0] ?? ''})`,
          };
    }
    const what = OTHER_DRIVERS.find(([pattern]) =>
      pattern.test(`${/^jdbc:(mysql|mariadb)/.test(url) ? 'mysql' : ''}:`),
    )?.[1];
    return {
      kind: 'other',
      what: `it uses ${what ?? 'another database'}, and init sets up only Postgres for Java apps`,
    };
  }
  if (effective.unknownProfiles && effective.has(key)) {
    return {
      kind: 'other',
      what: 'the build fills in which profile it starts with (spring.profiles.active), and each profile can have its own database',
    };
  }
  const sql = postgres || embedded !== undefined || sqlite || others.length > 0 || has(USES_SQL);
  if (!sql) return { kind: 'none' };
  // No address in the files: Spring Boot then makes a database in memory, when it has one.
  if (effective.written(key) === undefined && embedded !== undefined) {
    const inMemory = embedded[1];
    return {
      kind: 'memory',
      driver: DRIVERS.find(([pattern]) => pattern.test(inMemory))?.[1] ?? '',
      url: inMemory,
    };
  }
  if (postgres && others.length === 0) return own;
  if (others.length > 0 && !postgres) {
    return {
      kind: 'other',
      what: `it uses ${others[0] ?? ''}, and init sets up only Postgres for Java apps`,
    };
  }
  return {
    kind: 'other',
    what: postgres
      ? "it has drivers for several databases, and its settings don't say which one it uses"
      : "its settings don't say which database it uses",
  };
}

const DRIVERS: readonly (readonly [RegExp, string])[] = [
  [/^jdbc:h2:/, 'org.h2.Driver'],
  [/^jdbc:hsqldb:/, 'org.hsqldb.jdbc.JDBCDriver'],
  [/^jdbc:derby:/, 'org.apache.derby.jdbc.EmbeddedDriver'],
  [/^jdbc:sqlite:/, 'org.sqlite.JDBC'],
];

/** A file in the folder the app runs in, which is pairrun's own copy. */
function isOwnFile(url: string): boolean {
  const path = url
    .replace(/^jdbc:(h2|hsqldb|derby|sqlite):/, '')
    .replace(/^(file|directory):/, '')
    .split(/[;?]/)[0];
  return (
    path !== undefined &&
    !path.split('/').includes('..') &&
    (/^\.\/[\w./ -]+$/.test(path) ||
      (/^\w[\w.-]*(\/[\w.-]+)*$/.test(path) &&
        !/^(mem|memory|tcp|ssl|zip|res|classpath|jar)$/.test(path)))
  );
}

function foreignReason(
  database: Database,
  elsewhere: string | undefined,
  stores: readonly string[],
  effective: Effective,
  settings: SpringSettings,
): string | undefined {
  if (elsewhere !== undefined) return elsewhere;
  if (database.kind === 'other') return database.what;
  if (stores.length > 0) {
    return `it also uses ${stores.join(' and ')}, and init sets up only Postgres for Java apps`;
  }
  if (
    database.kind === 'none' &&
    settings.all.some(({ key }) => key.startsWith('spring.datasource.'))
  ) {
    return 'its settings name a database, but no driver for one was found';
  }
  return undefined;
}

function seedOf(app: string, dir: string, database: Database): { seed?: string } {
  if (database.kind !== 'postgres') return {};
  const names =
    /^(seeds?|demo|demo[-_]?data|sample[-_]?data|seed[-_]?data|test[-_]?data|dev[-_]?data)\.sql$/i;
  const folders = [
    'db',
    'src/main/resources/db',
    'src/main/resources',
    'sql',
    'scripts',
    'data',
    'database',
    '.',
  ];
  for (const from of new Set([app, dir])) {
    for (const folder of folders) {
      const name = listFiles(join(from, folder)).find((file) => names.test(file));
      if (name === undefined) continue;
      const path = join(from, folder, name);
      const sql = readText(path);
      // psql's own commands can connect elsewhere, read other files or run programs.
      if (sql === '' || /^\s*\\|\\(c|connect|i|ir|include|include_relative|!)\b/m.test(sql))
        continue;
      if (/\bdblink|\bpostgres_fdw\b|\bSUBSCRIPTION\b|\bPROGRAM\b/i.test(sql)) continue;
      const shown = relative(dir, path).split('\\').join('/');
      return {
        seed: `psql "\${PAIRRUN_DATABASE_URL:?}" --no-psqlrc --quiet --set ON_ERROR_STOP=1 --file ${quoted(shown)}`,
      };
    }
  }
  return {};
}

// ---------------------------------------------------------------------------
// Docker Compose
// ---------------------------------------------------------------------------

/**
 * Whether a Compose file runs the built app with databases of its own. In a container `localhost`
 * is the container itself, so only an address with another host can lead away.
 */
function composeIsOwn(
  dir: string,
  { file, appServices, prebuilt }: ComposeInfo,
  build: SpringBuild,
  settings: SpringSettings,
  elsewhere: string | undefined,
): boolean {
  const [only] = appServices;
  if (prebuilt.length > 0 || appServices.length > 1 || only?.port === undefined) return false;
  // The app's image is built from its code, so the same goes for that; settings are looked at below.
  if (elsewhere !== undefined) return false;
  const services = composeServices(join(dir, file));
  const service: Readonly<Record<string, unknown>> = { ...services?.get(only.name) };
  const said = JSON.stringify([service['command'], service['entrypoint'], service['build']]);
  if (/spring-boot:run|bootRun/.test(said)) return false;
  // Settings or an address as an argument win over everything else.
  if (GIVES_SETTINGS.test(said) || said.includes('://')) return false;
  // Any of these can put a settings file into the container. A volume with only a name starts empty.
  if ('configs' in service || 'secrets' in service) return false;
  const volumes: unknown[] = Array.isArray(service['volumes']) ? service['volumes'] : [];
  if (
    volumes.some((volume) =>
      isRecord(volume)
        ? volume['type'] !== 'volume' && volume['type'] !== 'tmpfs'
        : !/^\w[\w.-]*:/.test(String(volume)),
    )
  ) {
    return false;
  }
  if (
    [
      'env_file',
      'network_mode',
      'extra_hosts',
      'volumes_from',
      'extends',
      'links',
      'external_links',
    ].some((key) => key in service)
  ) {
    return false;
  }
  const context = isRecord(service['build']) ? service['build']['context'] : service['build'];
  const dockerfile = isRecord(service['build'])
    ? (service['build']['dockerfile'] ?? 'Dockerfile')
    : 'Dockerfile';
  const image =
    typeof context === 'string' && typeof dockerfile === 'string'
      ? readText(join(dir, context, dockerfile))
      : '';
  const inImage =
    typeof context === 'string' ? imageVariables(image, join(dir, context)) : undefined;
  const args = isRecord(service['build']) ? environmentOf(service['build']['args']) : {};
  const given = environmentOf(service['environment']);
  if (inImage === undefined || args === undefined || given === undefined) return false;
  const variables = { ...inImage, ...args, ...given };
  if (
    Object.keys(variables).some((name) =>
      /^(SPRING_APPLICATION_JSON|SPRING_CONFIG_|.*JAVA_.*OPT)/i.test(name),
    )
  ) {
    return false;
  }
  const effective = new Effective(settings, variables);
  const hosts = new Set([...(services?.keys() ?? []), 'localhost', '127.0.0.1']);
  const isOwn = (value: string | undefined): boolean =>
    value !== undefined && addressHosts(value).every((host) => hosts.has(host));
  const own = new Map(Object.entries(variables).map(([name, value]) => [plainKey(name), value]));
  const addresses = settings.all.filter(
    ({ key, value }) =>
      /(url|uris?|hosts?|nodes|servers|addresses|hostname|zone)(\[\d+\])?$/.test(key) &&
      /^spring\.(?!mail\.|security\.|messages\.|web\.|mvc\.)/.test(key) &&
      value !== '',
  );
  const named = addresses.every(({ key, value }) => {
    const given = own.get(plainKey(key.replaceAll('.', '')));
    return isOwn(given ?? effective.resolve(value));
  });
  const passed = Object.entries(variables).every(
    ([name, value]) =>
      !/URL|URI|HOST|SERVER|NODES|ADDRESS/i.test(name) || /^https?:/.test(value) || isOwn(value),
  );
  return named && passed && build.unseen === undefined;
}

/** Arguments that set something: `--spring.x=y` or `-Dspring.x=y`. Those of Java itself are fine. */
const GIVES_SETTINGS =
  /(^|["'\s=])(--[a-zA-Z][\w-]*\.[\w.-]*|--server|-D(?!(java|file|user|sun|jdk|maven|org\.gradle)\.|skip))/;

/** Images with a Java or a system in them, and no app's settings. */
const PLAIN_IMAGE =
  /(^|\/)([\w.-]*(temurin|openjdk|corretto|semeru|liberica|zulu|sapmachine|graalvm|jdk|jre)[\w.-]*|maven|gradle|java\d*[\w.-]*|ubuntu|debian|alpine|node|scratch|busybox|ubi\d+[\w./-]*|base-debian\d+)(:|@|$)/;

/** What a Dockerfile copies from the repository: the code, the build and what it made. */
const PLAIN_COPY =
  /^(\.\/?)?(\/?|[\w./*${}-]*\.(jar|war)|(src|\.mvn|gradle|buildSrc|build-logic)(\/.*)?|mvnw(\.cmd)?|gradlew(\.bat)?|[\w./*-]*(pom\.xml|\.gradle(\.kts)?)|gradle\.properties|gradle\*|\*\.gradle\*?|lombok\.config|package(-lock|\*)?\.json|[\w./-]*(target|build)(\/[\w./*-]*)?)$/;

/**
 * The variables a Dockerfile sets (ENV, and ARG with a value); undefined when it does something
 * that could bring other settings: a base image nobody knows, a file of settings, an argument.
 */
function imageVariables(image: string, context: string): Record<string, string> | undefined {
  const lines = image
    .replace(/^\s*#.*$/gm, '')
    .replace(/\\\r?\n/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length === 0) return undefined;
  if (
    /spring-boot:run|bootRun|SPRING_|JAVA_\w*OPT|jdbc:|-Dspring|--spring|<<-?["'\w]/.test(image)
  ) {
    return undefined;
  }
  const stages = new Set<string>();
  const variables: Record<string, string> = {};
  for (const line of lines) {
    const [, command = '', rest = ''] = /^(\w+)\s+(.*)$/.exec(line) ?? [];
    const words = rest.split(/\s+/);
    switch (command.toUpperCase()) {
      case 'FROM': {
        const [name = '', , stage] = words.filter((word) => !word.startsWith('--'));
        if (!stages.has(name) && !PLAIN_IMAGE.test(name)) return undefined;
        if (stage !== undefined) stages.add(stage);
        break;
      }
      case 'ARG':
      case 'ENV': {
        // ENV name value, or name=value several times.
        if (command.toUpperCase() === 'ENV' && !/^\w+=/.test(rest)) {
          variables[words[0] ?? ''] = words.slice(1).join(' ');
          break;
        }
        for (const [, name = '', value = ''] of rest.matchAll(
          /(\w+)=("(?:\\.|[^"])*"|'[^']*'|\S*)/g,
        )) {
          variables[name] = value.replace(/^(["'])(.*)\1$/, '$2');
        }
        break;
      }
      case 'COPY':
      case 'ADD': {
        const from = /--from=(\S+)/.exec(rest)?.[1];
        const files = (
          rest.includes('[') ? [...rest.matchAll(/"([^"]*)"/g)].map(([, one = '']) => one) : words
        )
          .filter((word) => !word.startsWith('--'))
          .slice(0, -1)
          .map((word) =>
            word.replace(/\$\{?(\w+)\}?/g, (all, name: string) => variables[name] ?? all),
          );
        // From another stage of this file: made by the lines that were looked at.
        if (from !== undefined && !stages.has(from) && !/^\d+$/.test(from)) return undefined;
        const plain = files.every((file) =>
          from === undefined
            ? PLAIN_COPY.test(file) ||
              ['pom.xml', 'build.gradle', 'build.gradle.kts'].some((name) =>
                existsSync(join(context, file, name)),
              )
            : !/(application|bootstrap)[\w*-]*\.(ya?ml|properties)|\/config\b/.test(file),
        );
        if (!plain) return undefined;
        break;
      }
      case 'RUN':
        if (/(application|bootstrap)[\w*-]*\.(ya?ml|properties|xml)|\/config\b/.test(rest))
          return undefined;
        break;
      case 'CMD':
      case 'ENTRYPOINT':
        // A script can set anything.
        if (GIVES_SETTINGS.test(rest) || /:\/\/|\.sh\b/.test(rest)) return undefined;
        break;
      default:
    }
  }
  return variables;
}

/** A service's variables; undefined when one comes from the shell without a value here. */
function environmentOf(written: unknown): Record<string, string> | undefined {
  const pairs: [string, unknown][] = Array.isArray(written)
    ? written.map((line): [string, unknown] => {
        const text = String(line);
        const at = text.indexOf('=');
        return at < 0 ? [text, undefined] : [text.slice(0, at), text.slice(at + 1)];
      })
    : isRecord(written)
      ? Object.entries(written)
      : [];
  if (pairs.some(([, value]) => value === undefined || value === null)) return undefined;
  return Object.fromEntries(pairs.map(([name, value]) => [name, String(value)]));
}

/** The hosts in an address, or a list of them; the text itself when it's only a host. */
function addressHosts(value: string): string[] {
  if (/^jdbc:(h2:mem|hsqldb:mem|derby:memory|sqlite):/.test(value)) return [];
  const inside = /:\/\/(?:[^@/]*@)?([^/?;]+)/.exec(value)?.[1] ?? value;
  return inside.split(',').map((host) => host.trim().replace(/:\d+$/, ''));
}

// ---------------------------------------------------------------------------
// The page that says the app is ready
// ---------------------------------------------------------------------------

function contextPath(effective: Effective): string {
  const path = (
    effective.value('server.servlet.contextpath') ??
    effective.value('spring.webflux.basepath') ??
    ''
  ).trim();
  return /^\/[\w./-]*\w$/.test(path) ? path : '';
}

function healthPath(
  build: SpringBuild,
  effective: Effective,
  settings: SpringSettings,
  has: (pattern: RegExp) => boolean,
  context: string,
): string | undefined {
  const code = build.parts
    .flatMap((part) => sourceFilesOf(part).files)
    .map((path) => readSource(path) ?? '')
    .filter((text) =>
      /SecurityFilterChain|WebSecurityConfigurerAdapter|SecurityWebFilterChain|Mapping\b/.test(
        text,
      ),
    );
  const security = code.filter((text) =>
    /SecurityFilterChain|WebSecurityConfigurerAdapter|SecurityWebFilterChain/.test(text),
  );
  // An app with rules of its own lets everybody see a page only when they say so.
  const open = (path: string): boolean =>
    !has(/security|oauth2-(client|resource)/) ||
    (security.length === 0
      ? path.startsWith('/actuator/')
      : security.some(
          (text) =>
            /anyRequest\(\)\s*\.\s*permitAll|anyExchange\(\)\s*\.\s*permitAll/.test(text) ||
            text.includes(path.split('/').slice(0, 2).join('/')) ||
            (path.startsWith('/actuator/') && text.includes('EndpointRequest')),
        ));

  const base = (effective.value('management.endpoints.web.basepath') ?? '/actuator').replace(
    /\/$/,
    '',
  );
  const off = settings.all.some(
    ({ key, value }) =>
      (/^management\.(endpoint\.health\.(enabled|access)|endpoints\.(access\.default|enabledbydefault))$/.test(
        key,
      ) &&
        /^(false|none)$/i.test(value)) ||
      (/^management\.endpoints\.web\.exposure\.exclude(\[\d+\])?$/.test(key) &&
        /health|\*/.test(value)) ||
      (key === 'management.endpoints.web.exposure.include' && !/health|\*/.test(value)) ||
      key === 'management.endpoints.web.pathmapping.health' ||
      // Seen on a port of its own, under a path of its own.
      key === 'management.server.basepath',
  );
  const actuator = `${base}/health`;
  if (has(/spring-boot-starter-actuator$/) && !off && open(actuator))
    return `${context}${actuator}`;

  const own = HEALTH_PATHS.find((path) =>
    code.some(
      (text) =>
        new RegExp(`@(?:Get|Request)Mapping\\([^)]*"${path}"`).test(text) &&
        !/@RequestMapping\([^)]*\)\s*(?:public\s+)?(?:final\s+)?class/.test(text),
    ),
  );
  if (own !== undefined && open(own)) return `${context}${own}`;
  if (security.length === 0 && !has(/security/)) {
    const file = ['robots.txt', 'favicon.ico'].find((name) =>
      ['static', 'public'].some((folder) => resourceExists(build.app, `${folder}/${name}`)),
    );
    if (file !== undefined) return `${context}/${file}`;
  }
  // Then the first page will do: the tables are there before the app answers at all.
  return context === '' ? undefined : `${context}/`;
}

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

function buildNotes(
  build: SpringBuild,
  dir: string,
  hasPackageJson: boolean,
  has: (pattern: RegExp) => boolean,
  notes: string[],
): void {
  if (!existsSync(join(build.root, build.tool === 'maven' ? 'mvnw' : 'gradlew'))) {
    notes.push(
      `Spring Boot: there is no ${build.tool === 'maven' ? 'Maven' : 'Gradle'} wrapper, so the build uses the version GitHub's machine has, which changes. Add one with ${build.tool === 'maven' ? 'mvn wrapper:wrapper' : 'gradle wrapper'}`,
    );
  } else if (
    build.tool === 'gradle' &&
    !existsSync(join(build.root, 'gradle/wrapper/gradle-wrapper.jar'))
  ) {
    notes.push(
      "Spring Boot: gradle/wrapper/gradle-wrapper.jar isn't in the repository, and ./gradlew needs it. Commit it",
    );
  }
  const text = build.files.map((file) => file.text).join('\n');
  if (
    hasPackageJson &&
    dir === build.app &&
    !/frontend-maven-plugin|node-gradle|gradle\.node|npm/i.test(text)
  ) {
    notes.push(
      "Spring Boot: the build doesn't seem to use package.json. If your pages need its CSS or scripts, put its install and build commands at the start of app.build",
    );
  }
  if (has(/^com\.oracle\.database\.jdbc:/)) return;
  if (/https:\/\/maven\.pkg\.github\.com|<repository>[\s\S]*?<url>\s*\$\{/.test(text)) {
    notes.push(
      'Spring Boot: the build takes libraries from a private repository. If that needs a login, put it in a secret and add its name to app.secrets',
    );
  }
}

function databaseNotes(
  database: Database,
  build: SpringBuild,
  effective: Effective,
  has: (pattern: RegExp) => boolean,
  notes: string[],
): void {
  if (database.kind === 'memory' || database.kind === 'file') {
    notes.push(
      `Spring Boot: with the settings it starts with, the app's database is ${database.kind === 'memory' ? 'in its own memory' : "a file in the app's folder"}. pairrun can't put that back between runs, so what a flow writes stays for the next one${has(/^org\.postgresql:postgresql$/) ? '. The app also has a Postgres driver: to measure that instead, see "Another profile" in guide/spring.md' : ''}`,
    );
  }
  if (database.kind !== 'postgres') return;
  if (needsTables(build.app, database, effective, has)) {
    notes.push(
      "Spring Boot: nothing in the app makes its tables, so app.start sets SPRING_JPA_HIBERNATE_DDL_AUTO=update, which makes them in pairrun's own database",
    );
  }
  const runsScripts = effective.value('spring.sql.init.mode') === 'always';
  if (resourceExists(build.app, 'data.sql') && !runsScripts) {
    notes.push(
      "Spring Boot: the app has a data.sql, which it only runs with spring.sql.init.mode=always. For its rows in pairrun's database, add SPRING_SQL_INIT_MODE=always to app.start (with Hibernate's tables also SPRING_JPA_DEFER_DATASOURCE_INITIALIZATION=true)",
    );
  } else if (seedOf(build.app, build.app, database).seed === undefined && !runsScripts) {
    notes.push(
      'Spring Boot: no rows for the pages were found, so they may be empty, and an N+1 query only shows with several rows. Add some in app.seed, like psql "${PAIRRUN_DATABASE_URL:?}" --file db/seed.sql',
    );
  }
}

function pageNotes(build: SpringBuild, notes: string[]): void {
  const https = build.parts
    .flatMap((part) => sourceFilesOf(part).files)
    .some((path) =>
      /\brequiresSecure\b|\bredirectToHttps\b|\brequiresChannel\b/.test(readSource(path) ?? ''),
    );
  if (https) {
    notes.push(
      "Spring Boot: the app sends visitors to https://, and pairrun opens it on http://localhost. Make that depend on a setting that app.start can turn off, or the pages won't open",
    );
  }
}

/** The guide's file, which sends each query with its line. */
function hasTracingFile(build: SpringBuild): boolean {
  return build.parts
    .flatMap((part) => sourceFilesOf(part).files)
    .some((path) => {
      const text = readText(path);
      return text.includes('"code.stacktrace"') && text.includes('PAIRRUN_OTEL_URL');
    });
}

/** Variables the settings need and give no value for: the app stops without them. */
function neededNames(settings: SpringSettings, effective: Effective): string[] {
  return [
    ...new Set(
      settings.all
        .filter(
          ({ key, profile }) =>
            !/^spring\.(datasource|flyway|liquibase)\./.test(key) &&
            (profile === undefined || effective.profiles.includes(profile)),
        )
        .flatMap(({ value }) =>
          [...value.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)].map((match) => match[1] ?? ''),
        ),
    ),
  ].filter((name) => name !== 'PORT');
}
