import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { type Detection, detectProject, isDevServer } from './detect.js';
import { guessSetup } from './guess.js';
import { readProperties, readYaml } from './spring-settings.js';

const ROOT = join(import.meta.dirname, '../../../..');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string | undefined>;

function folder(files: Files): string {
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-spring-'));
  dirs.push(dir);
  for (const [path, text] of Object.entries<string | undefined>({ '.git/HEAD': '', ...files })) {
    if (text === undefined) continue;
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    if (/(mvnw|gradlew)$/.test(path)) chmodSync(join(dir, path), 0o755);
  }
  return dir;
}

const dependency = (name: string, more = ''): string => {
  const [group = '', artifact = ''] = name.includes(':')
    ? name.split(':')
    : ['org.springframework.boot', `spring-boot-starter-${name}`];
  return `<dependency><groupId>${group}</groupId><artifactId>${artifact}</artifactId>${more}</dependency>`;
};
const PARENT =
  '<parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>4.2.1</version></parent>';
const pom = (dependencies: readonly string[], more = '', parent = PARENT): string =>
  `<project>${parent}<groupId>com.acme</groupId><artifactId>shop</artifactId>${more}<dependencies>${dependencies.map((name) => dependency(name)).join('')}</dependencies></project>`;
const PG = 'org.postgresql:postgresql';
const H2 = 'com.h2database:h2';
const BASE = ['webmvc', 'data-jpa', 'flyway', PG];

const MAIN = 'src/main/java/com/acme/ShopApplication.java';
const YML = 'src/main/resources/application.yml';
const PROPS = 'src/main/resources/application.properties';
const APP: Files = {
  mvnw: '#!/bin/sh\n',
  'pom.xml': pom(BASE),
  [MAIN]:
    '@SpringBootApplication\npublic class ShopApplication {\n  public static void main(String[] args) { SpringApplication.run(ShopApplication.class, args); }\n}\n',
  [YML]: 'spring:\n  datasource:\n    url: jdbc:postgresql://localhost:5432/shop\n',
};
const detect = (changes: Files = {}): Detection => detectProject(folder({ ...APP, ...changes }));

const START = [
  'SERVER_PORT=$PORT',
  ...[
    'SPRING_DATASOURCE_URL',
    'SPRING_DATASOURCE_HIKARI_JDBCURL',
    'SPRING_FLYWAY_URL',
    'SPRING_LIQUIBASE_URL',
  ].map((name) => `${name}="\${SPRING_DATASOURCE_URL:?}"`),
].join(' ');

describe('Spring Boot detection (§13 M35)', () => {
  it('recognises a Maven app with Postgres', () => {
    expect(detect()).toMatchObject({
      framework: 'Spring Boot',
      build: './mvnw --batch-mode --no-transfer-progress package -DskipTests',
      start: `${START} java -jar target/*.jar`,
      unset: ['SPRING*', 'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS'],
      postgres: { urlEnv: 'SPRING_DATASOURCE_URL' },
    });
  });

  it('is what the example has', () => {
    const found = detectProject(join(ROOT, 'examples/spring-trails'));
    expect(found).toMatchObject({
      framework: 'Spring Boot',
      start: `${START} java -jar target/*.jar`,
      health: '/actuator/health',
      seed: 'psql "${PAIRRUN_DATABASE_URL:?}" --no-psqlrc --quiet --set ON_ERROR_STOP=1 --file db/seed.sql',
      postgres: { fromSpans: true },
    });
    expect(found.noStart).toBeUndefined();
  });

  it.each<[string, Files, string]>([
    [
      'no wrapper',
      { mvnw: undefined },
      'mvn --batch-mode --no-transfer-progress package -DskipTests',
    ],
    [
      'Gradle',
      {
        'pom.xml': undefined,
        gradlew: '',
        'build.gradle': "implementation 'org.postgresql:postgresql'",
      },
      './gradlew --no-daemon bootJar',
    ],
    [
      'Gradle without a wrapper',
      { 'pom.xml': undefined, 'build.gradle.kts': 'runtimeOnly("org.postgresql:postgresql")' },
      'gradle --no-daemon bootJar',
    ],
    [
      'a war',
      {
        'pom.xml': undefined,
        gradlew: '',
        'build.gradle': "plugins {\n  id 'war'\n}\nimplementation 'org.postgresql:postgresql'",
      },
      './gradlew --no-daemon bootWar',
    ],
  ])('builds with %s', (_, changes, build) => {
    expect(detect(changes).build).toBe(build);
  });

  it('recognises Kotlin', () => {
    const found = detect({
      [MAIN]: undefined,
      'src/main/kotlin/Shop.kt':
        '@SpringBootApplication class Shop\nfun main(args: Array<String>) { runApplication<Shop>(*args) }\n',
    });
    expect(found.framework).toBe('Spring Boot');
    expect(found.start).toContain('java -jar');
  });

  it("isn't fooled by a library, a comment, or a plain Java program", () => {
    expect(detect({ [MAIN]: '// @SpringBootApplication\nclass A {}' }).framework).toBeUndefined();
    expect(detect({ 'pom.xml': undefined }).framework).toBeUndefined();
  });

  it('comes before package.json', () => {
    const found = detect({ 'package.json': '{"scripts":{"start":"webpack serve"}}' });
    expect(found.framework).toBe('Spring Boot');
    expect(found.start).toContain('java -jar');
  });

  it('finds the one app in a build of several parts, and builds it from the top', () => {
    const module = (name: string, dependencies: string[]): string =>
      pom(dependencies).replace('<artifactId>shop<', `<artifactId>${name}<`);
    const parts: Files = {
      [MAIN]: undefined,
      [YML]: undefined,
      'pom.xml': pom([], '<modules><module>core</module><module>web</module></modules>'),
      'core/pom.xml': module('core', []),
      'web/pom.xml': module('web', [...BASE, 'com.acme:core']),
      [`web/${MAIN}`]: APP[MAIN],
    };
    expect(detect(parts)).toMatchObject({
      build:
        './mvnw --batch-mode --no-transfer-progress --projects web --also-make package -DskipTests',
      start: `${START} java -jar web/target/*.jar`,
    });
    // From the app's own folder.
    const dir = folder({ ...APP, ...parts });
    expect(detectProject(join(dir, 'web')).build).toBe(
      '(cd .. && ./mvnw --batch-mode --no-transfer-progress --projects web --also-make package -DskipTests)',
    );
    const two = detect({ ...parts, [`core/${MAIN}`]: APP[MAIN] });
    expect(two.noStart).toContain('several Spring Boot apps (core, web)');
    expect(two.start).toBeUndefined();
  });

  it("takes a demo when it's the only app, and leaves it out next to a real one", () => {
    const build = pom([], '<modules><module>demo</module><module>web</module></modules>');
    const parts = (...names: string[]): Files =>
      Object.fromEntries([
        ...Object.keys(APP).map((path) => [path, undefined]),
        ['pom.xml', build],
        ...names.flatMap((name) => [
          [`${name}/pom.xml`, pom(BASE)],
          [`${name}/${MAIN}`, APP[MAIN]],
        ]),
      ]) as Files;
    expect(detect(parts('demo')).start).toContain('demo/target/*.jar');
    expect(detect(parts('demo', 'web')).start).toContain('web/target/*.jar');
  });

  it("uses Gradle's name for a part in another folder, and needs no build file at the top", () => {
    const found = detect({
      ...Object.fromEntries(Object.keys(APP).map((path) => [path, undefined])),
      gradlew: '',
      'settings.gradle': "include ':web'\nproject(':web').projectDir = file('apps/web')\n",
      'apps/web/build.gradle': "implementation 'org.postgresql:postgresql'\n",
      [`apps/web/${MAIN}`]: APP[MAIN],
    });
    expect(found.build).toBe('./gradlew --no-daemon :web:bootJar');
    expect(found.start).toContain('java -jar apps/web/build/libs/*.jar');
  });

  it('starts the app, not the jar with its sources', () => {
    const { start } = detect({
      'pom.xml': pom(
        BASE,
        '<build><plugins><plugin><artifactId>maven-source-plugin</artifactId><executions><execution/></executions></plugin></plugins></build>',
      ),
    });
    const command = /java -jar "(\$\(.*\))"$/.exec(start ?? '')?.[1] ?? '';
    const dir = folder({
      'target/shop-1.jar': '',
      'target/shop-1-sources.jar': '',
      'target/shop-1-javadoc.jar': '',
    });
    expect(execFileSync('sh', ['-c', `echo "${command}"`], { cwd: dir, encoding: 'utf8' })).toBe(
      'target/shop-1.jar\n',
    );
  });

  it("doesn't say a project is missing when settings.gradle renames them (M37, Conductor)", () => {
    const files = (settings: string): Files => ({
      'settings.gradle': settings,
      'server/build.gradle':
        "plugins { id 'org.springframework.boot' version '4.2.1' }\ndependencies {\n  implementation project(':acme-core')\n}\n",
      [`server/${MAIN}`]: APP[MAIN],
      'core/build.gradle': '',
    });
    const reason = (settings: string): string | undefined =>
      detectProject(join(folder(files(settings)), 'server')).noStart;
    expect(
      reason(
        "rootProject.name = 'acme'\ninclude 'server', 'core'\nrootProject.children.each { it.name = \"acme-${it.name}\" }\n",
      ),
    ).toMatch(/can't tell where the project acme-core comes from: settings\.gradle gives/);
    expect(reason("rootProject.name = 'acme'\ninclude 'server', 'core'\n")).toMatch(
      /can't read the project acme-core, which isn't in this repository/,
    );
  });

  it('leaves a Next.js app alone that has Spring in a folder below it', () => {
    const found = detect({
      ...Object.fromEntries(Object.keys(APP).map((path) => [path, undefined])),
      'package.json': '{"scripts":{"start":"next start"},"dependencies":{"next":"16.0.0"}}',
      'settings.gradle': "include 'api'\n",
      'api/build.gradle': "implementation 'org.postgresql:postgresql'\n",
      [`api/${MAIN}`]: APP[MAIN],
    });
    expect(found.framework).toBe('Next.js');
    expect(found.start).toBe('npm start');
  });

  it('uses the health route when everybody can see it', () => {
    const health = (dependencies: string[], changes: Files = {}): string | undefined =>
      detect({ 'pom.xml': pom([...BASE, ...dependencies]), ...changes }).health;
    expect(health(['actuator'])).toBe('/actuator/health');
    expect(health([])).toBeUndefined();
    expect(health(['actuator'], { [PROPS]: 'server.servlet.context-path=/shop\n' })).toBe(
      '/shop/actuator/health',
    );
    expect(health(['actuator'], { [PROPS]: 'management.endpoints.web.base-path=/manage\n' })).toBe(
      '/manage/health',
    );
    expect(
      health(['actuator'], { [PROPS]: 'management.endpoint.health.enabled=false\n' }),
    ).toBeUndefined();
    const chain = (rule: string): Files => ({
      'src/main/java/com/acme/Security.java': `class Security { SecurityFilterChain chain(HttpSecurity http) { http.authorizeHttpRequests(a -> a${rule}); } }`,
    });
    expect(
      health(['actuator', 'security'], chain('.anyRequest().authenticated()')),
    ).toBeUndefined();
    expect(
      health(['actuator', 'security'], chain('.requestMatchers("/actuator/health").permitAll()')),
    ).toBe('/actuator/health');
  });

  it('turns off what keeps pairrun out on http://localhost', () => {
    const { start } = detect({
      [PROPS]:
        'server.ssl.key-store=classpath:a.p12\nserver.servlet.session.cookie.secure=true\nmanagement.server.port=9000\n',
    });
    expect(start).toContain('SERVER_SSL_ENABLED=false');
    expect(start).toContain('SERVER_SERVLET_SESSION_COOKIE_SECURE=false');
    expect(start).toContain('MANAGEMENT_SERVER_PORT=$PORT');
  });

  it("makes the tables only when nothing in the app does, and only in pairrun's database", () => {
    const ddl = 'SPRING_JPA_HIBERNATE_DDL_AUTO=update';
    const jpa = pom(['webmvc', 'data-jpa', PG]);
    expect(detect({ 'pom.xml': jpa }).start).toContain(ddl);
    expect(detect().start).not.toContain(ddl);
    expect(
      detect({ 'pom.xml': jpa, [PROPS]: 'spring.jpa.hibernate.ddl-auto=create\n' }).start,
    ).not.toContain(ddl);
  });

  it('knows the dev servers', () => {
    expect(isDevServer('./mvnw spring-boot:run')).toBe(true);
    expect(isDevServer('./gradlew bootRun')).toBe(true);
    expect(isDevServer('java -jar target/shop.jar')).toBe(false);
  });

  it('sets up an app without a pairrun.yml', async () => {
    const files = { ...APP, [PROPS]: 'server.servlet.context-path=/shop\n' };
    const guessed = await guessSetup({
      dir: folder(files),
      configPath: 'pairrun.yml',
      baseFiles: Object.keys(files),
      prFiles: Object.keys(files),
    });
    const text = JSON.stringify(guessed);
    expect(text).toContain('SPRING_DATASOURCE_URL');
    expect(text).toContain('"/shop/"');
  });

  it("doesn't, when the PR's files could lead that command to another database", async () => {
    const guess = (changes: Files): Promise<unknown> =>
      guessSetup({
        dir: folder(APP),
        configPath: 'pairrun.yml',
        baseFiles: Object.keys(APP),
        prFiles: Object.keys(APP),
        prDir: () => Promise.resolve(folder({ ...APP, ...changes })),
      });
    await expect(guess({})).resolves.toBeDefined();
    await expect(
      guess({ [PROPS]: 'reports.url=jdbc:postgresql://db.acme.com/r\n' }),
    ).rejects.toThrow(/with this PR's files.*reports\.url/);
  });
});

/** The rule: no command that could reach a database pairrun didn't start. */
function refused(changes: Files): string | undefined {
  const found = detect(changes);
  // Never half a refusal: with a reason there's no command, no seed, and the flag for the others.
  if (found.noStart !== undefined) {
    expect(found.start).toBeUndefined();
    expect(found.seed).toBeUndefined();
    expect(found.foreignDatabase).toBe(true);
  }
  return found.noStart;
}
const java = (code: string): Files => ({ 'src/main/java/com/acme/Config.java': code });
const gradle = (script: string): Files => ({
  'pom.xml': undefined,
  'build.gradle': `implementation 'org.postgresql:postgresql'\n${script}`,
});

describe('a Spring Boot app stays away from other databases (§13 M35)', () => {
  it("gives every address in the settings pairrun's own", () => {
    const { start } = detect({
      [PROPS]:
        'spring.datasource.hikari.jdbcUrl=jdbc:postgresql://db.acme.com/shop\nspring.flyway.url=${FLYWAY_URL}\nspring.liquibase.url=x\nspring.datasource.driver-class-name=com.p6spy.engine.spy.P6SpyDriver\n',
    });
    for (const name of [
      'SPRING_DATASOURCE_URL',
      'SPRING_DATASOURCE_HIKARI_JDBCURL',
      'SPRING_FLYWAY_URL',
      'SPRING_LIQUIBASE_URL',
    ]) {
      expect(start).toContain(`${name}="\${SPRING_DATASOURCE_URL:?}"`);
    }
    expect(start).toContain('SPRING_DATASOURCE_DRIVERCLASSNAME=org.postgresql.Driver');
  });

  it('gives them all, also when no file names one: code or a library could', () => {
    expect(detect().start).toContain(START);
    const { start } = detect({ [YML]: '', 'pom.xml': pom(['webmvc', 'data-jpa', 'flyway', H2]) });
    for (const name of ['HIKARI_JDBCURL', 'FLYWAY_URL', 'LIQUIBASE_URL']) {
      expect(start).toContain(`${name}='\${spring.datasource.url}'`);
    }
    // H2 lets in only the user that made the database.
    expect(start).toContain(
      "SPRING_FLYWAY_USER='${spring.datasource.hikari.username:${spring.datasource.username:sa}}'",
    );
  });

  it.each<[string, Files]>([
    [
      '@PropertySource',
      {
        ...java('@Configuration @PropertySource("classpath:db/db.properties") class C {}'),
        'src/main/resources/db/db.properties': 'reports.url=jdbc:postgresql://live/r\n',
      },
    ],
    [
      '@PropertySource with another ending',
      {
        ...java('@PropertySource(value = {"db.conf"}, ignoreResourceNotFound = true) class C {}'),
        'src/main/resources/db.conf': 'reports.url=jdbc:postgresql://live/r\n',
      },
    ],
    [
      'a profile of an imported file',
      {
        [PROPS]: 'spring.config.import=optional:file:./conf/db.yml\nspring.profiles.active=prod\n',
        'conf/db.yml': 'a: b\n',
        'conf/db-prod.yml': 'reports.url: jdbc:postgresql://live/r\n',
      },
    ],
    [
      'the folder of the code',
      { 'src/main/java/application.yml': 'reports.url: jdbc:postgresql://live/r\n' },
    ],
    ['brackets', { [PROPS]: 'reports.datasource[url]=${LIVE}\n' }],
  ])('reads the settings in %s', (_, changes) => {
    expect(refused(changes)).toMatch(/reports\.(datasource\.)?url/);
  });

  it("doesn't trust a link to another folder", () => {
    const dir = folder({ ...APP, 'shared/application.yml': 'a: b\n' });
    symlinkSync('../../../shared', join(dir, 'src/main/resources/config'));
    expect(detectProject(dir).noStart).toContain('a link to another one');
  });

  it.each<[string, Files]>([
    ['a second database', { [PROPS]: 'app.reports.url=jdbc:postgresql://db.acme.com/r\n' }],
    ['a second one, from a variable', { [PROPS]: 'reports.datasource.url=${REPORTS_URL}\n' }],
    [
      'a second one in a profile',
      { 'src/main/resources/application-live.yml': 'reports:\n  jdbc-url: ${X}\n' },
    ],
    ['another key of the datasource', { [PROPS]: 'spring.datasource.reports.url=x\n' }],
    [
      'a pool of its own',
      { [PROPS]: 'spring.datasource.type=org.apache.tomcat.jdbc.pool.DataSource\n' },
    ],
    ['a JNDI name', { [PROPS]: 'spring.datasource.jndi-name=java:/shop\n' }],
    [
      'a driver property with a host',
      { [PROPS]: 'spring.datasource.hikari.data-source-properties.serverName=db\n' },
    ],
    ['a data source class', { [PROPS]: 'spring.datasource.hikari.data-source-class-name=a.B\n' }],
    [
      "Hibernate's own address",
      { [PROPS]: 'spring.jpa.properties.hibernate.connection.url=${DB_URL}\n' },
    ],
    [
      'a config server',
      { [PROPS]: 'spring.config.import=optional:configserver:http://config:8888\n' },
    ],
    ['settings outside the app', { [PROPS]: 'spring.config.import=optional:file:/etc/shop.yml\n' }],
    ['settings in a folder above', { [PROPS]: 'spring.config.import=file:../shop.yml\n' }],
    [
      'a second one in a file that is brought in',
      {
        [PROPS]: 'spring.config.import=optional:file:./local.yml\n',
        'local.yml': 'reports.url: jdbc:postgresql://db.acme.com/r\n',
      },
    ],
    [
      'settings in a folder of another name',
      {
        'pom.xml': pom(
          BASE,
          '<build><resources><resource><directory>conf</directory></resource></resources></build>',
        ),
      },
    ],
    [
      'settings in the folder it starts in',
      { 'config/application.yml': 'x.url: jdbc:postgresql://a/b\n' },
    ],
    ['a settings file that is not YAML', { [YML]: 'spring: [\n' }],
    ['settings in XML', { 'src/main/resources/application.xml': '<properties/>' }],
    [
      'no address and two drivers',
      { [YML]: '', 'pom.xml': pom([...BASE, 'com.mysql:mysql-connector-j']) },
    ],
    [
      'MySQL',
      {
        [YML]: 'spring.datasource.url: jdbc:mysql://localhost/shop\n',
        'pom.xml': pom(['webmvc', 'data-jpa', 'com.mysql:mysql-connector-j']),
      },
    ],
    [
      'an H2 file in the home folder',
      { [YML]: 'spring.datasource.url: jdbc:h2:~/shop\n', 'pom.xml': pom(['data-jpa', H2]) },
    ],
    [
      'an H2 file elsewhere',
      {
        [YML]: 'spring.datasource.url: jdbc:h2:file:/var/shop\n',
        'pom.xml': pom(['data-jpa', H2]),
      },
    ],
    [
      'an H2 server',
      { [YML]: 'spring.datasource.url: jdbc:h2:tcp://db/shop\n', 'pom.xml': pom(['data-jpa', H2]) },
    ],
    [
      'an H2 address that runs SQL',
      {
        [YML]: "spring.datasource.url: jdbc:h2:mem:a;INIT=RUNSCRIPT FROM 'x'\n",
        'pom.xml': pom(['data-jpa', H2]),
      },
    ],
    [
      'a profile that the build fills in',
      {
        [YML]:
          "spring.profiles.active: '@profile@'\n---\nspring.config.activate.on-profile: live\nspring.datasource.url: jdbc:postgresql://a/b\n",
        'pom.xml': pom([...BASE, H2]),
      },
    ],
    [
      'its own DataSource',
      java(
        'class C { @Bean public DataSource reports() { return DataSourceBuilder.create().url(url).build(); } }',
      ),
    ],
    [
      'its own DataSource in Kotlin',
      { 'src/main/kotlin/C.kt': 'class C { @Bean fun reports(): DataSource = make() }' },
    ],
    ['its own connection', java('class C { void a() { DriverManager.getConnection(url); } }')],
    ['an address in code', java('class C { String url = "jdbc:postgresql://db.acme.com/r"; }')],
    ['connection details', java('class C implements JdbcConnectionDetails {}')],
    [
      'system properties',
      java('class C { static { System.setProperty("spring.datasource.url", x); } }'),
    ],
    ['its own settings', java('class C implements EnvironmentPostProcessor {}')],
    [
      'settings as arguments',
      java('class C { void a() { run(C.class, "--spring.datasource.url=" + url); } }'),
    ],
    [
      'default settings in code',
      java(
        'class C { void a() { app.setDefaultProperties(Map.of("spring.flyway.url", System.getenv("LIVE"))); } }',
      ),
    ],
    [
      'settings in the builder',
      java(
        'class C { void a() { new SpringApplicationBuilder(C.class).properties("spring.flyway.url=${LIVE}").run(); } }',
      ),
    ],
    // The app then reads TRAILS_SPRING_DATASOURCE_URL, and none of the variables pairrun gives it.
    [
      'a prefix for its variables',
      java(
        'class C { static void main(String[] a) { app.setEnvironmentPrefix("trails"); app.run(a); } }',
      ),
    ],
    [
      'a prefix for its variables, in a builder',
      java('class C { Object a() { return builder.environmentPrefix("trails").run(); } }'),
    ],
    [
      'a prefix for its variables, in Kotlin',
      {
        'src/main/kotlin/C.kt': 'fun main() { runApplication<A> { environmentPrefix = "trails" } }',
      },
    ],
    [
      'a pool made from other settings',
      java('class C { Object a() { return binder.bind("two", HikariDataSource.class).get(); } }'),
    ],
    [
      "a database's driver used directly",
      java('class C { void a(java.sql.Driver d) { d.connect(System.getenv("LIVE"), null); } }'),
    ],
    [
      'a database change that runs a program',
      { 'src/main/resources/db/migration/V2__copy.sql': "COPY trails TO PROGRAM 'psql -h live';" },
    ],
    [
      "a change to Flyway's settings",
      java(
        'class C { @Bean FlywayConfigurationCustomizer c() { return cfg -> cfg.dataSource(url, null, null); } }',
      ),
    ],
    [
      "a change to the pool's address in Kotlin",
      { 'src/main/kotlin/C.kt': 'fun a(pool: HikariDataSource) { pool.jdbcUrl = live }' },
    ],
    [
      'an entity manager with an address',
      java(
        'class C { Object a() { b.getJpaPropertyMap().put("jakarta.persistence.jdbc.url", System.getenv("LIVE")); return b; } }',
      ),
    ],
    [
      'a second set of settings in Kotlin',
      {
        'src/main/kotlin/C.kt':
          'class C { @Bean @ConfigurationProperties("app.reports") fun reports() = DataSourceProperties() }',
      },
    ],
    [
      'a DataSource from its own settings',
      java('class C { Object a(Props p) { return p.initializeDataSourceBuilder(); } }'),
    ],
    [
      '@PropertySource of a file that is not there',
      java('@PropertySource("classpath:gone.properties") class C {}'),
    ],
    ['@PropertySource of a constant', java('@PropertySource(Names.FILE) class C {}')],
    [
      'a dependency whose name is a property',
      {
        'pom.xml': pom(
          [...BASE, '${g}:${store}'],
          '<properties><g>org.springframework.boot</g><store>spring-boot-starter-data-redis</store></properties>',
        ),
      },
    ],
    ['a dependency nobody can name', { 'pom.xml': pom([...BASE, 'org.x:${store}']) }],
    [
      "another store's address without its library",
      { [PROPS]: 'spring.data.redis.host=${REDIS_HOST}\n' },
    ],
    ...[
      'org.springframework.ai:spring-ai-starter-vector-store-qdrant',
      'com.azure:azure-spring-data-cosmos',
      'com.google.firebase:firebase-admin',
      'com.datastax.oss:java-driver-core',
      'net.spy:spymemcached',
      'com.meilisearch.sdk:meilisearch-java',
      'io.etcd:jetcd-core',
      'com.arangodb:arangodb-spring-data',
      'io.vertx:vertx-pg-client',
      'org.springframework.cloud:spring-cloud-stream-binder-kafka',
    ].map((name): [string, Files] => [name, { 'pom.xml': pom([...BASE, name]) }]),
    [
      "a Gradle plugin of the company's",
      gradle("plugins { id 'com.acme.spring-service' version '3' }\n"),
    ],
    [
      'a version catalog from a server',
      {
        ...gradle('implementation libs.redis\n'),
        'settings.gradle':
          'dependencyResolutionManagement { versionCatalogs { libs { from("com.acme:catalog:1") } } }\n',
      },
    ],
    [
      'a version catalog of another name',
      {
        ...gradle('implementation deps.redis\n'),
        'settings.gradle':
          'dependencyResolutionManagement { versionCatalogs { deps { from(files("gradle/deps.versions.toml")) } } }\n',
        'gradle/deps.versions.toml':
          '[libraries]\nredis = "org.springframework.boot:spring-boot-starter-data-redis:4"\n',
      },
    ],
    [
      'a library that a script looks up',
      {
        ...gradle("plugins { id 'shop.spring' }\n"),
        'gradle/libs.versions.toml':
          '[libraries]\nstarter-redis = { module = "org.springframework.boot:spring-boot-starter-data-redis" }\n',
        'build-logic/src/main/kotlin/shop.spring.gradle.kts':
          'dependencies {\n  "implementation"(libs.findLibrary("starter-redis").get())\n}\n',
      },
    ],
    [
      'a library that an included build adds',
      {
        ...gradle("plugins { id 'shop.spring' }\n"),
        'settings.gradle': 'pluginManagement { includeBuild("conventions") }\n',
        'conventions/src/main/kotlin/shop.spring.gradle.kts':
          'dependencies {\n  implementation("org.springframework.boot:spring-boot-starter-data-mongodb")\n}\n',
      },
    ],
    ['a dependency from a variable', gradle('implementation store\n')],
    [
      'a dependency from a map',
      gradle(
        "ext.names = [redis: 'org.springframework.boot:spring-boot-starter-data-redis:4']\nimplementation names.redis\n",
      ),
    ],
    [
      'dependencies made in a loop',
      gradle(
        '[\'data-redis\'].each { implementation "org.springframework.boot:spring-boot-starter-$it" }\n',
      ),
    ],
    [
      'a dependency in the middle of a line',
      gradle(
        "if (live) { runtimeOnly 'org.springframework.boot:spring-boot-starter-data-redis' }\n",
      ),
    ],
    [
      "a client of another store, from another library's library",
      java('class C { Object a() { return MongoClients.create(System.getenv("LIVE")); } }'),
    ],
    [
      'beans in XML, deeper down',
      {
        'src/main/resources/ctx/db/beans.xml':
          '<beans><bean class="org.x.BasicDataSource"><property name="url" value="${LIVE}"/></bean></beans>',
      },
    ],
    [
      'jOOQ with an address',
      java('class C { Object a = DSL.using(System.getenv("LIVE"), u, p); }'),
    ],
    [
      'a persistence unit of its own',
      java('class C { Object a() { return Persistence.createEntityManagerFactory("b", map); } }'),
    ],
    [
      'a database program',
      java('class C { void a() { new ProcessBuilder("psql", url).start(); } }'),
    ],
    [
      'beans in XML',
      { 'src/main/resources/beans.xml': '<beans><bean class="a.DataSource"/></beans>' },
    ],
    [
      'a migration that links to another',
      { 'src/main/resources/db/migration/V1__a.sql': "select * from dblink('host=db', 'x');" },
    ],
    [
      'a config client',
      { 'pom.xml': pom([...BASE, 'org.springframework.cloud:spring-cloud-starter-config']) },
    ],
    [
      'a secrets service',
      { 'pom.xml': pom([...BASE, 'com.google.cloud:spring-cloud-gcp-starter-secretmanager']) },
    ],
    ['Redis', { 'pom.xml': pom([...BASE, 'data-redis']) }],
    ['MongoDB', { 'pom.xml': pom([...BASE, 'data-mongodb']) }],
    ['Kafka', { 'pom.xml': pom([...BASE, 'org.springframework.kafka:spring-kafka']) }],
    [
      "a library of the company's",
      { 'pom.xml': pom([...BASE, 'com.acme.platform:database-starter']) },
    ],
    [
      "a parent of the company's",
      {
        'pom.xml': pom(
          BASE,
          '',
          '<parent><groupId>com.acme</groupId><artifactId>parent</artifactId></parent>',
        ),
      },
    ],
    [
      'Flyway in the build',
      {
        'pom.xml': pom(
          BASE,
          '<build><plugins><plugin><artifactId>flyway-maven-plugin</artifactId><executions><execution/></executions></plugin></plugins></build>',
        ),
      },
    ],
    [
      'Flyway in a Gradle build',
      {
        'pom.xml': undefined,
        'build.gradle':
          "implementation 'org.postgresql:postgresql'\nbootJar.dependsOn flywayMigrate\n",
      },
    ],
    [
      'a Gradle script from the internet',
      {
        'pom.xml': undefined,
        'build.gradle':
          "implementation 'org.postgresql:postgresql'\napply from: 'https://acme.com/x.gradle'\n",
      },
    ],
  ])('writes no start command with %s', (_, changes) => {
    expect(refused(changes)).toMatch(/pairrun can't be sure/);
  });

  it.each<[string, Files]>([
    [
      'pool settings',
      {
        [PROPS]:
          'spring.datasource.hikari.maximum-pool-size=5\nspring.datasource.hikari.data-source-properties.cachePrepStmts=true\n',
      },
    ],
    [
      'a comment about another address',
      java('// jdbc:postgresql://db.acme.com/x\n/* DriverManager */ class C {}'),
    ],
    [
      'settings of its own files',
      { [PROPS]: 'spring.config.import=classpath:extra.yml,optional:file:./local.yml\n' },
    ],
    [
      'a file it names in code',
      {
        ...java('@PropertySource("classpath:db/shop.properties") class C {}'),
        'src/main/resources/db/shop.properties': 'spring.flyway.url=${LIVE}\nshop.name=x\n',
      },
    ],
    [
      'libraries and plugins that everybody has',
      {
        ...gradle(
          "plugins {\n  id 'java'\n  id 'org.sonarqube' version '6'\n  alias(libs.plugins.boot)\n}\nimplementation libs.starter.web\nimplementation platform(SpringBootPlugin.BOM_COORDINATES)\nimplementation fileTree(dir: 'libs', include: ['*.jar'])\n",
        ),
        'gradle/libs.versions.toml':
          '[libraries]\nstarter-web = "org.springframework.boot:spring-boot-starter-web:4"\n[plugins]\nboot = { id = "org.springframework.boot", version = "4.2.1" }\n',
      },
    ],
    [
      'a line of dashes',
      java('class C { void a() { log.info("-------"); log.info("--- done ---"); } }'),
    ],
    [
      'a DataSource it only uses',
      java('class C { C(DataSource dataSource) { this.dataSource = dataSource; } }'),
    ],
    [
      'the tools of its tests',
      {
        'pom.xml': pom(BASE).replace(
          '</dependencies>',
          `${dependency('data-redis', '<scope>test</scope>')}</dependencies>`,
        ),
      },
    ],
  ])('writes one with %s', (_, changes) => {
    expect(refused(changes)).toBeUndefined();
  });

  it("gives an in-memory database's address itself, so nothing else can", () => {
    const { start, postgres } = detect({
      [YML]: '',
      'pom.xml': pom(['webmvc', 'data-jpa', H2, PG]),
    });
    expect(start).toContain("SPRING_DATASOURCE_URL='jdbc:h2:mem:pairrun;");
    expect(postgres).toBeUndefined();
  });

  it('knows that SQLite makes a database for each connection in memory', () => {
    const memory = (...more: string[]): Detection =>
      detect({
        [YML]: 'spring.datasource.url: "jdbc:sqlite::memory:"\n',
        'pom.xml': pom(['webmvc', 'jdbc', 'org.xerial:sqlite-jdbc', ...more]),
      });
    expect(memory().start).toContain("SPRING_DATASOURCE_URL='jdbc:sqlite::memory:'");
    expect(memory('flyway').noStart).toContain('a new, empty one for each connection');
  });

  it("doesn't join the developer's own containers", () => {
    const { start } = detect({
      'pom.xml': pom([...BASE, 'org.springframework.boot:spring-boot-docker-compose']),
    });
    expect(start).toContain('SPRING_DOCKER_COMPOSE_ENABLED=false');
  });

  it('takes a Compose file only when each address in it is its own', () => {
    const compose = (address: string): Files => ({
      Dockerfile:
        'FROM eclipse-temurin:21\nCOPY target/a.jar /a.jar\nCMD ["java","-jar","/a.jar"]\n',
      'docker-compose.yml': `services:\n  web:\n    build: .\n    ports: ["8080:8080"]\n    environment:\n      SPRING_DATASOURCE_URL: ${address}\n  db:\n    image: postgres:17\n`,
    });
    const kept = (address: string): number => detect(compose(address)).compose.length;
    expect(kept('jdbc:postgresql://db:5432/shop')).toBe(1);
    expect(kept('jdbc:postgresql://db.acme.com/shop')).toBe(0);
    expect(kept('jdbc:postgresql://${DB_HOST}/shop')).toBe(0);
    expect(kept('jdbc:postgresql://db,db.acme.com/shop')).toBe(0);
  });

  it.each<[string, string, string, number]>([
    ['nothing more', '', '', 1],
    ['a volume with a name', '    volumes: ["files:/data"]\n', '', 1],
    ['a variable of the image', '', 'ENV TZ=UTC\nARG JAR=target/a.jar\nCOPY ${JAR} /b.jar\n', 1],
    [
      'a settings file in a volume',
      '    volumes: ["./deploy/application.yml:/app/config/application.yml"]\n',
      '',
      0,
    ],
    ['a secret', '    secrets: [db]\n', '', 0],
    [
      'an address as an argument',
      '    command: ["java","-jar","a.jar","--spring.datasource.url=jdbc:postgresql://live/x"]\n',
      '',
      0,
    ],
    ['a system property', '    entrypoint: java -Dreports.db=live -jar a.jar\n', '', 0],
    ['a host in the image', '', 'ENV DB_HOST=live.acme.com\n', 0],
    ['settings in the image', '', 'COPY deploy/prod.yml /app/config/application.yml\n', 0],
    ['an unknown image', '', 'FROM registry.acme.com/base:3\n', 0],
    ['a script that starts it', '', 'ENTRYPOINT ["/start.sh"]\n', 0],
  ])('looks at what a Compose file brings along: %s', (_, service, image, kept) => {
    const found = detect({
      Dockerfile: `FROM eclipse-temurin:21\nCOPY target/a.jar /a.jar\n${image}CMD ["java","-jar","/a.jar"]\n`,
      'docker-compose.yml': `services:\n  web:\n    build: .\n    ports: ["8080:8080"]\n    environment:\n      SPRING_DATASOURCE_URL: jdbc:postgresql://db:5432/shop\n${service}  db:\n    image: postgres:17\n`,
    });
    expect(found.compose).toHaveLength(kept);
  });

  it('leaves out a seed that can connect elsewhere', () => {
    const seed = (sql: string): string | undefined => detect({ 'db/seed.sql': sql }).seed;
    expect(seed('insert into a values (1);')).toContain('--file db/seed.sql');
    expect(seed('\\connect live\ninsert into a values (1);')).toBeUndefined();
    expect(seed('\\! psql live')).toBeUndefined();
    expect(seed("select dblink_connect('host=db');")).toBeUndefined();
  });
});

describe("Spring's settings files", () => {
  it('reads .properties as Java does', () => {
    expect(
      readProperties('a.jdbc-url : x\\\n   y\n! no\n#---\nb\\u002ec=\\u0031\\:2\nlast\n'),
    ).toEqual([
      [['a.jdbcurl', 'xy']],
      [
        ['b.c', '1:2'],
        ['last', ''],
      ],
    ]);
  });

  it('reads YAML in one level or several, with lists and anchors', () => {
    expect(readYaml('a:\n  b-c: 1\n  d: [x, y]\ne.f: 2\n---\ng: &h {i: 3}\nj: {<<: *h}\n')).toEqual(
      [
        [
          ['a.bc', '1'],
          ['a.d[0]', 'x'],
          ['a.d[1]', 'y'],
          ['a.d', 'x,y'],
          ['e.f', '2'],
        ],
        [
          ['g.i', '3'],
          ['j.i', '3'],
        ],
      ],
    );
    expect(readYaml('a: [')).toBeUndefined();
  });
});
