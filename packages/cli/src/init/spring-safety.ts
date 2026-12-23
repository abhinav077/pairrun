/**
 * Looks for ways a Spring Boot app could reach a database pairrun didn't start (spec §13 M35). An
 * app changes its tables when it *starts* (Flyway, Liquibase, Hibernate, schema.sql), so missing one
 * here could change or empty a real database. When in doubt the answer is a no. It is a search for
 * the ways that are known, not a proof: code can always open a connection in some other way.
 */

import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';

import { listDirs, listFiles, readText } from './files.js';
import { readSource, sourceFilesOf, type Dependency, type SpringBuild } from './spring-build.js';
import type { NamedInCode, SpringSettings } from './spring-settings.js';

/**
 * Settings with an address of their own, next to the main one's. The start command always gives them
 * pairrun's, whether or not a file names them: a variable wins over every file, so one that was
 * missed can't lead away. Where the library isn't there, nothing reads them.
 */
export const ADDRESSES: Readonly<Record<string, string>> = {
  'spring.datasource.hikari.jdbcurl': 'SPRING_DATASOURCE_HIKARI_JDBCURL',
  'spring.flyway.url': 'SPRING_FLYWAY_URL',
  'spring.liquibase.url': 'SPRING_LIQUIBASE_URL',
};

/** The pool settings that say how it works, not where it connects. */
const HIKARI = new Set(
  `poolname maximumpoolsize minimumidle idletimeout maxlifetime connectiontimeout validationtimeout
  initializationfailtimeout leakdetectionthreshold keepalivetime autocommit readonly
  transactionisolation connectiontestquery connectioninitsql schema catalog registermbeans
  isolateinternalqueries allowpoolsuspension username password driverclassname jdbcurl`.split(
    /\s+/,
  ),
);
/** What a driver takes as the place to connect to, next to or instead of its address. */
const POOL_ADDRESS =
  /url|host|socket|instance|address|^(port|port_?numbers?|servers?|server_?names?|database|database_?name|db_?name|service|service_?name|pg.*)$/;
const DATASOURCE = new Set(
  `url username password driverclassname name generateuniquename initializationmode schema data
  schemausername schemapassword datausername datapassword platform continueonerror separator
  sqlscriptencoding embeddeddatabaseconnection`.split(/\s+/),
);

/** Libraries that take settings from another machine, or bring connections of their own. */
const ELSEWHERE: readonly (readonly [RegExp, string])[] = [
  [
    /^org\.springframework\.cloud:spring-cloud(-starter)?(-config(?!-server|-monitor)|-bootstrap|-vault|-consul|-zookeeper|-kubernetes|-gcp|-aws|-azure|-alibaba|-task|-dataflow)/,
    'settings from another server',
  ],
  [
    /^(com\.google\.cloud|io\.awspring\.cloud|com\.azure\.spring|com\.alibaba\.cloud|com\.alibaba\.nacos|com\.alibaba\.boot|com\.ctrip\.framework\.apollo|org\.springframework\.vault|com\.oracle\.cloud\.spring|io\.fabric8|com\.launchdarkly)(:|\.)/,
    'settings from another server',
  ],
  [/^io\.pivotal\.cfenv:|:spring-cloud-bindings$/, 'an address from the platform it runs on'],
  [
    /^com\.amazonaws\.secretsmanager:|^software\.amazon\.awssdk:(ssm|secretsmanager)$/,
    'an address from a secrets service',
  ],
  [
    /^(io\.zonky\.test|io\.github\.cdimascio|me\.paulschwarz|io\.github\.dotenv|co\.uzzu)[:.]/,
    'variables from a .env file',
  ],
  [
    /dynamic-datasource|shardingsphere|sharding-jdbc|multi-?tenan|^com\.alibaba:druid|c3p0|commons-dbcp|tomcat-jdbc|vibur|^com\.oracle\.database\.jdbc:ucp|agroal|bonecp/,
    'a connection pool with an address of its own',
  ],
];

/** What an app starts talking to as soon as it runs, next to a SQL database. */
const STORES: readonly (readonly [RegExp, string])[] = [
  [/r2dbc/, 'a database through R2DBC'],
  [/mongo/, 'MongoDB'],
  [/redis|redisson|jedis|lettuce|valkey/, 'Redis'],
  [/cassandra/, 'Cassandra'],
  [/neo4j/, 'Neo4j'],
  [/couchbase|couchdb/, 'Couchbase'],
  [/elasticsearch|opensearch/, 'Elasticsearch'],
  [/solr/, 'Solr'],
  [/influx/, 'InfluxDB'],
  [/clickhouse/, 'ClickHouse'],
  [/dynamodb/, 'DynamoDB'],
  [/ldap(?!-test)/, 'LDAP'],
  [/hazelcast|infinispan|ignite|geode|gemfire/, 'a shared cache'],
  [/spring-kafka|kafka-clients|kafka-streams|starter-kafka/, 'Kafka'],
  [/amqp|rabbit/, 'RabbitMQ'],
  [/pulsar/, 'Pulsar'],
  [/activemq|artemis|starter-jms/, 'a message queue'],
  [/qdrant|weaviate|milvus|chroma-?(db|store)|pinecone|typesense/, 'a vector database'],
  [/^com\.azure:azure-(spring-data-)?cosmos/, 'Azure Cosmos DB'],
  [/^com\.google\.firebase:/, 'Firebase'],
  [/^com\.(datastax|scylladb)\./, 'Cassandra'],
  [/arangodb/, 'ArangoDB'],
  [/memcached|xmemcached|:simple-spring-memcached/, 'Memcached'],
  [/meilisearch|algolia/, 'a search service'],
  [/jetcd|etcd4j/, 'etcd'],
  [/orientdb|janusgraph|aerospike|tarantool|hbase|ravendb|couchdb|dgraph/, 'another database'],
  [
    /^io\.(vertx|smallrye\.reactive):.*-(pg|mysql|mssql|oracle|db2|sql|jdbc)-client/,
    'a database client of its own',
  ],
  [/spring-cloud-(starter-)?stream|rocketmq|jnats|nats-spring|mqtt/, 'a message queue'],
  [/eureka-client|consul-discovery|zookeeper-discovery|nacos-discovery/, 'a service registry'],
];

/** Code that makes a connection, or decides where one goes. */
const OWN_CONNECTION = new RegExp(
  [
    String.raw`\b(DataSourceBuilder|HikariConfig|HikariDataSource|DriverManager|DriverManagerDataSource|SimpleDriverDataSource|SingleConnectionDataSource|BasicDataSource|DruidDataSource\w*|ComboPooledDataSource|JdbcConnectionPool|JdbcDataSource|AbstractRoutingDataSource|JndiDataSourceLookup|JndiObjectFactoryBean|InitialContext|ConnectionFactories|ConnectionFactoryBuilder|FluentConfiguration|SQLiteDataSource\w*|JdbcConnectionDetails|FlywayConnectionDetails|LiquibaseConnectionDetails)\b`,
    String.raw`\b(new\s+)?(PG|Pg|Mysql|MariaDb|Oracle|SQLServer|Hikari)\w*DataSource\s*\(`,
    String.raw`[=({,]\s*(\w+\.)*DataSourceProperties\s*\(|\binitializeDataSourceBuilder\b`,
    String.raw`\bFlywayConfigurationCustomizer\b|\.\s*dataSource\s*\(`,
    String.raw`\b(LocalEntityManagerFactoryBean|setPersistenceXmlLocations?|setPersistenceUnitManager)\b`,
    String.raw`["'.](jdbc|connection)\.(url|datasource)["']|\b(JAKARTA_|JPA_)?JDBC_URL\b|\bAvailableSettings\s*\.\s*(URL|DATASOURCE)\b`,
    String.raw`\bnew\s+(\w+\.)*(DataSourceProperties|LiquibaseProperties|FlywayProperties|StandardEnvironment|StandardServletEnvironment)\b`,
    // A method that returns one: a bean of the app's own.
    String.raw`\b\w*DataSource(Properties)?\s+\w+\s*\([^;{]*\)\s*(throws[\w\s,.]+)?\{`,
    String.raw`\bfun\s+\w+\s*\([^{=]*\)\s*:\s*\w*DataSource(Properties)?\b`,
    String.raw`\bjava\.sql\.Driver\b|\bDriver\s*\(\s*\)|\bdriver\.connect\s*\(|\bClass\.forName\s*\(\s*"[\w.]*(Driver|jdbc)`,
    String.raw`\bFlyway\s*\.\s*configure\b|\bJdbi\s*\.\s*create\b|\bPersistence\s*\.\s*createEntityManagerFactory\b|\bSql\s*\.\s*(newInstance|withInstance)\b|\bDatabase\s*\.\s*connect\s*\(|\bDSL\s*\.\s*using\s*\(\s*(?!(this\.)?\w*(DataSource|conn(ection)?|config(uration)?|SQLDialect|ctx|context|trx|transaction)\b)`,
  ].join('|'),
  'i',
);
/** The client of another store, made in code. Its library can come with another one. */
const OTHER_CLIENT =
  /\b(MongoClients?|MongoClientSettings|Jedis(Pool|Cluster|Pooled)?|RedisClient|RedisClusterClient|LettuceConnectionFactory|JedisConnectionFactory|CqlSession|GraphDatabase\s*\.\s*driver|KafkaProducer|KafkaConsumer|RestHighLevelClient|InfluxDBClientFactory)\b/;
/**
 * Code that changes the settings before the app reads them. With a prefix for its variables, the app
 * doesn't read pairrun's, and uses the address in its files.
 */
const OWN_SETTINGS =
  /\b(setEnvironmentPrefix|environmentPrefix)\b|\b(EnvironmentPostProcessor|ApplicationContextInitializer|PropertySourceLoader|PropertySourceLocator|ConfigDataLoader|ApplicationEnvironmentPreparedEvent|Dotenv\w*)\b|\bSystem\s*\.\s*(setProperty|setProperties|getProperties)\b|\.\s*(addFirst|addBefore|setEnvironment|setAddCommandLineProperties)\s*\(|\bgetPropertySources\b|["']--\w[\w.-]*(=|["'])|\b(setDefaultProperties|setDefaultProperty|\w*PropertySourceFactory|(Map|Properties|Resource|SystemEnvironment|CommandLine|Composite)PropertySource|SpringApplicationJson\w*)\b|\bSpringApplicationBuilder\b[\s\S]*\.\s*(properties|environment|initializers|listeners)\s*\(|\b(DataSource|Flyway|Liquibase)Properties\b[\s\S]*(\.\s*setUrl\s*\(|\burl\s*=[^=])|["']spring\.(?!(security|mail|web|mvc)\.)[\w.-]*(url|uri|uris|host|import|location)["'=]|@ImportResource\s*\([^)]*(?:file:|\$\{|https?:)|\.\s*(setJdbcUrl|setDataSourceUrl|setDataSourceJNDI|setDataSourceClassName|setDataSourceProperties|addDataSourceProperty)\s*\(|\bjdbcUrl\s*=[^=]/;
/** A program that works on databases, started by the app or its build. */
const DATABASE_PROGRAM =
  /["'\s/](psql|pg_restore|pg_dump|createdb|dropdb|mysql|mysqladmin|mongosh?|redis-cli|sqlplus|flyway|liquibase)["'\s]/;
const RUNS_PROGRAMS =
  /\bProcessBuilder\b|\bRuntime\s*\.\s*getRuntime\b|\bexec\s*[({]|\bcommandLine\b/;

/** An address in code or settings that isn't a database in the app's own memory. */
const ADDRESS =
  /\b(?:jdbc|r2dbcs?):(?!(?:h2:mem|hsqldb:mem|derby:memory|tc|r2dbc:h2:mem):)[a-z]|\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|neo4j(?:\+s)?|bolt|cassandra):\/\//i;

/** The first way to a database pairrun didn't start, in plain words; undefined when there is none. */
export function wayElsewhere(
  build: SpringBuild,
  settings: SpringSettings,
  dir: string,
): string | undefined {
  return (
    inBuild(build, dir) ??
    inDependencies(build.dependencies) ??
    inSettings(settings) ??
    inCode(build, dir)
  );
}

export function otherStores(dependencies: readonly Dependency[]): string[] {
  return [
    ...new Set(
      dependencies.flatMap(({ group, name }) => {
        const found = STORES.find(([pattern]) => pattern.test(`${group}:${name}`.toLowerCase()));
        return found === undefined ? [] : [found[1]];
      }),
    ),
  ];
}

function inDependencies(dependencies: readonly Dependency[]): string | undefined {
  for (const { group, name } of dependencies) {
    const found = ELSEWHERE.find(([pattern]) => pattern.test(`${group}:${name}`));
    if (found !== undefined) return `${name} can bring ${found[1]}`;
  }
  return undefined;
}

/** A build can run migrations or read a database's tables to write code from them. */
function inBuild(build: SpringBuild, dir: string): string | undefined {
  if (build.unseen !== undefined)
    return build.renamed === true
      ? `pairrun can't tell where ${build.unseen} comes from: settings.gradle gives the projects other names than their folders, so it may be one of them`
      : `pairrun can't read ${build.unseen}, which isn't in this repository`;
  for (const { path, text } of build.files) {
    const shown = relative(dir, path).split('\\').join('/');
    const folder = otherFolder(text);
    if (folder !== undefined) return `${shown} takes code or settings from ${folder} too`;
    if (build.tool === 'maven') {
      for (const [plugin] of text.matchAll(/<plugin>[\s\S]*?<\/plugin>/g)) {
        const name = /<artifactId>\s*([^<\s]+)/.exec(plugin)?.[1] ?? '';
        if (!/<execution>|<executions>/.test(plugin)) continue;
        if (
          /flyway|liquibase|jooq|sql|hibernate|dbunit|mybatis|ebean|querydsl|db-/i.test(name) ||
          (/exec|antrun|groovy|gmaven|script|properties/i.test(name) &&
            (ADDRESS.test(plugin) || DATABASE_PROGRAM.test(plugin) || /<sql\b|jdbc/i.test(plugin)))
        ) {
          return `${name} in ${shown} runs during the build and may use a database`;
        }
      }
      continue;
    }
    const codeFromTables = /\bjooq\b/i.test(text) && /\bjdbc\b/i.test(text);
    const chained =
      /\b(dependsOn|finalizedBy)\b[^\n]*(flyway|liquibase|migrat|jooq|sql|database|\bdb)/i.test(
        text,
      );
    if (
      codeFromTables ||
      chained ||
      OWN_CONNECTION.test(text) ||
      (RUNS_PROGRAMS.test(text) && DATABASE_PROGRAM.test(text))
    ) {
      return `${shown} may use a database during the build`;
    }
  }
  return undefined;
}

/** A folder of code or settings that this doesn't look in. What the build itself makes is fine. */
function otherFolder(text: string): string | undefined {
  const maven = [
    ...text.matchAll(/<resource>[\s\S]*?<directory>\s*([^<\s]+)/g),
    ...text.matchAll(/<(?:sourceDirectory|source)>\s*([^<\s]*\/[^<\s]*)/g),
  ];
  const gradle = [...text.matchAll(/\bsrcDirs?\b[^\n"']*(["'][^\n]*)/g)].flatMap(
    ([, list = '']) => [...list.matchAll(/["']([^"']+)["']/g)],
  );
  return [...maven, ...gradle]
    .map(([, folder = '']) => folder.replace(/^\$\{(project\.)?basedir\}\//, ''))
    .find(
      (folder) =>
        !folder.startsWith('\\') &&
        !/^(\.\/)?src\/(main\/(java|kotlin|resources|groovy|webapp)|\w*[tT]est\w*)(\/|$)/.test(
          folder,
        ) &&
        !/^(target|build|generated|out)(\/|$)|^\$\{?(project\.)?(build\.?[dD]ir|buildDir|layout)|\$\{project\.build\./.test(
          folder,
        ),
    );
}

/** The files that `@PropertySource` names: settings, read before any other. */
export function propertySources(build: SpringBuild): NamedInCode {
  const locations: string[] = [];
  for (const path of build.parts.flatMap((part) => sourceFilesOf(part).files)) {
    for (const [, inside = ''] of (readSource(path) ?? '').matchAll(
      /@(?:[\w.]+\.)?PropertySource\s*\(((?:"(?:\\.|[^"\\])*"|[^)"])*)\)/g,
    )) {
      // Without the names of what isn't a file.
      const rest = inside
        .replace(/\b(name|encoding)\s*=\s*"[^"]*"|\bignoreResourceNotFound\s*=\s*\w+/g, '')
        .replace(/\b(value\s*=|arrayOf\s*\()/g, '');
      const found = [...rest.matchAll(/"([^"]*)"/g)].map(([, location = '']) => location);
      const unread = 'what the code takes settings from (@PropertySource)';
      if (/\w/.test(rest.replace(/"[^"]*"/g, '')) || found.length === 0) {
        return { locations, unread };
      }
      for (const location of found) {
        const file = /^(?:classpath:)?\/?([\w][\w./-]*)$/.exec(location)?.[1];
        if (file === undefined || file.split('/').includes('..')) return { locations, unread };
        locations.push(`classpath:${file}`);
      }
    }
  }
  return { locations: [...new Set(locations)] };
}

/** Other stores that the settings give an address: a dependency that isn't seen can bring one. */
export function namedStores({ all }: SpringSettings): string[] {
  const named = all.find(
    ({ key, value }) => value !== '' && STORE_KEYS.test(key) && STORE_ADDRESS.test(key),
  );
  return named === undefined ? [] : [`what ${named.file} names in ${named.key}`];
}

const STORE_KEYS =
  /^spring\.(data\.(?!web|jpa|jdbc|rest)|redis|mongodb|kafka|rabbitmq|cassandra|neo4j|couchbase|elasticsearch|opensearch|ldap|pulsar|artemis|activemq|influx|hazelcast|ai\.vectorstore|cloud\.stream|session\.redis)/;
const STORE_ADDRESS =
  /(url|uris?|hosts?|hostname|nodes|servers?|address(es)?|endpoints?|contactpoints|brokers?|connectionstring)(\[\d+\])?$/;

function inSettings({ all, unread }: SpringSettings): string | undefined {
  if (unread !== undefined) return `${unread} can't be read without starting the app`;
  for (const { key, value, file } of all) {
    const said = (what: string): string => `${file} ${what}`;
    const last = key.slice(key.lastIndexOf('.') + 1);
    if (key in ADDRESSES || key === 'spring.datasource.url') continue;
    if (key === 'spring.datasource.type') {
      if (value.endsWith('.HikariDataSource')) continue;
      return said('picks another connection pool (spring.datasource.type)');
    }
    if (key.startsWith('spring.datasource.hikari.datasourceproperties.')) {
      if (!POOL_ADDRESS.test(last)) continue;
      return said(`sets ${key}, which can lead to another database`);
    }
    if (key.startsWith('spring.datasource.hikari.')) {
      if (HIKARI.has(key.slice('spring.datasource.hikari.'.length))) continue;
      return said(`sets ${key}, which can lead to another database`);
    }
    if (key.startsWith('spring.datasource.')) {
      // Older versions take a list of scripts: spring.datasource.schema[0].
      if (DATASOURCE.has(key.slice('spring.datasource.'.length).replace(/\[\d+\]$/, ''))) continue;
      return said(`sets ${key}, which can lead to another database`);
    }
    if (/^spring\.config\.import(\[\d+\])?$/.test(key)) continue; // readSettings followed it.
    if (/^spring\.config\.(location|additionallocation|name)/.test(key)) {
      return said(`takes settings from another place (${key})`);
    }
    if (/^spring\.(cloud\.config\.(?!enabled)|r2dbc\.)/.test(key)) {
      return said(`sets ${key}`);
    }
    if (ADDRESS.test(value)) return said(`has another database's address (${key})`);
    if (LINKED.test(value)) return said(`links the database to another one (${key})`);
    if (/hibernate\.connection\.(datasource|providerclass)/.test(key)) {
      return said(`sets ${key}, which can lead to another database`);
    }
    if (
      /datasource|database|jdbc|flyway|liquibase|connection|persistence|\bdb\b/.test(key) &&
      /url$|uri$|host$|jndiname$|datasourceclassname$/.test(last)
    ) {
      return said(`has another database's address (${key})`);
    }
  }
  return undefined;
}

function inCode(build: SpringBuild, dir: string): string | undefined {
  for (const part of build.parts) {
    const { files, all } = sourceFilesOf(part);
    const shown = (path: string): string => relative(dir, path).split('\\').join('/');
    if (!all) return `${shown(part) || 'the app'} has more code than pairrun reads`;
    for (const path of files) {
      const code = readSource(path);
      if (code === undefined) return `${shown(path)} is too big to read`;
      // The guide's tracing file wraps the app's own pool, and makes no connection.
      if (code.includes('"code.stacktrace"') && code.includes('PAIRRUN_OTEL_URL')) continue;
      if (OWN_CONNECTION.test(code) || ADDRESS.test(code)) {
        return `${shown(path)} connects to a database in its own way`;
      }
      if (OTHER_CLIENT.test(code)) return `${shown(path)} connects to another store in its own way`;
      if (OWN_SETTINGS.test(code)) return `${shown(path)} changes the app's settings by itself`;
      if (RUNS_PROGRAMS.test(code) && DATABASE_PROGRAM.test(code)) {
        return `${shown(path)} runs a database program`;
      }
    }
    const xml = xmlFiles(part).find((path) =>
      /DataSource\b|\bjdbc\b|<jee:jndi|Connection(Factory|Source)\b/i.test(
        readText(path)
          .replace(/<!--[\s\S]*?-->/g, '')
          .replace(/<!DOCTYPE[^>]*>|xmlns(:\w+)?="[^"]*"|[\w:]+="http[^"]*"/g, ''),
      ),
    );
    if (xml !== undefined) return `${shown(xml)} connects to a database in its own way`;
    const linked = changeFiles(join(part, 'src/main')).find((path) => LINKED.test(readText(path)));
    if (linked !== undefined) return `${shown(linked)} links the database to another one`;
    if (existsSync(join(part, 'src/main/webapp/META-INF/context.xml'))) {
      return `${shown(join(part, 'src/main/webapp/META-INF/context.xml'))} may name a database`;
    }
  }
  return undefined;
}

/** SQL that reaches from one database into another, or runs a program. */
const LINKED =
  /\bdblink|\bpostgres_fdw\b|\bFOREIGN\s+DATA\s+WRAPPER\b|\bCREATE\s+SUBSCRIPTION\b|\bLINKED\s+TABLE\b|\b(TO|FROM)\s+PROGRAM\b/i;

/** The database changes an app brings: SQL, and Liquibase's XML, YAML and JSON. */
function changeFiles(dir: string, depth = 0): string[] {
  if (depth > 8) return [];
  return [
    ...listFiles(dir)
      .filter((name) => /\.(sql|xml|ya?ml|json)$/.test(name))
      .map((name) => join(dir, name)),
    ...listDirs(dir)
      .filter((name) => !['static', 'public', 'node_modules', 'webapp'].includes(name))
      .flatMap((name) => changeFiles(join(dir, name), depth + 1)),
  ];
}

/** The XML files with beans or logging in them, wherever they are. Mappers and database changes are elsewhere. */
function xmlFiles(part: string): string[] {
  const resources = join(part, 'src/main/resources');
  return [
    ...['', 'META-INF', 'config', 'spring'].flatMap((folder) =>
      listFiles(join(resources, folder))
        .filter((name) => name.endsWith('.xml'))
        .map((name) => join(resources, folder, name)),
    ),
    ...changeFiles(join(part, 'src/main')).filter(
      (path) => path.endsWith('.xml') && /<(\w+:)?beans\b/.test(readText(path)),
    ),
  ];
}
