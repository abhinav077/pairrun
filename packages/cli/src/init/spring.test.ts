import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

const START = 'SERVER_PORT=$PORT SPRING_DATASOURCE_URL="${SPRING_DATASOURCE_URL:?}"';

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

  it('also those of a profile that is off', () => {
    const { start } = detect({
      'src/main/resources/application-live.yml': 'spring.flyway.url: jdbc:postgresql://a/b\n',
    });
    expect(start).toContain('SPRING_FLYWAY_URL=');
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
