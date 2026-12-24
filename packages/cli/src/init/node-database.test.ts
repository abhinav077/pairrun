import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { chooseApp, Prompt } from './choose-app.js';
import { detectProject, type Detection } from './detect.js';
import { guessSetup } from './guess.js';
import { nameKind } from './node-names.js';
import type { InitApp } from './templates.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string>;

const LIVE = "new pg.Client('postgres://me@live.example.com/x');";

function folder(files: Files): string {
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-node-'));
  dirs.push(dir);
  for (const [path, text] of Object.entries({ '.git/HEAD': '', ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const pkg = (scripts: object = {}, dependencies: object = {}, more: object = {}): string =>
  JSON.stringify({
    scripts: { start: 'node server.js', seed: 'node seed.js', ...scripts },
    dependencies: { express: '5', pg: '8', ...dependencies },
    ...more,
  });

/** An Express app whose seed uses the address pairrun gives it. */
const SAFE: Files = {
  'package.json': pkg(),
  'server.js': "import { pool } from './db.js';\n",
  'db.js':
    "import pg from 'pg';\nexport const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });\n",
  'seed.js': "import { pool } from './db.js';\nawait pool.query('TRUNCATE books');\n",
};

const detect = (files: Files, app = '.'): Detection =>
  detectProject(join(folder({ ...SAFE, ...files }), app));

async function setup(files: Files): Promise<{ app: InitApp; said: string }> {
  const said: string[] = [];
  const app = await chooseApp(detect(files), undefined, new Prompt(undefined), said);
  return { app, said: said.join('\n') };
}

describe('whose database a Node app uses (§13 M36)', () => {
  it('writes the seed when everything reads the variable pairrun sets', async () => {
    const { app, said } = await setup({});
    expect(app).toMatchObject({ seed: 'npm run seed', database: { urlEnv: 'DATABASE_URL' } });
    expect(app.unset).toBeUndefined();
    expect(said).not.toContain('no app.seed');
  });

  it('says when the app needs a database that plain commands do not start (M37)', async () => {
    const mongo = {
      'package.json': JSON.stringify({
        scripts: { start: 'node server.js' },
        dependencies: { express: '5', mongoose: '9' },
      }),
      'server.js': "import mongoose from 'mongoose';\nmongoose.connect(process.env.DATABASE);\n",
      'db.js': '',
      'seed.js': '',
    };
    const { said } = await setup(mongo);
    expect(said).toContain('the app uses MongoDB (mongoose)');
    expect(said).toContain('app.compose');
    expect((await setup({})).said).not.toContain('app.compose');
  });

  it.each<[string, Files]>([
    [
      'a default next to the variable',
      {
        'db.js':
          "import pg from 'pg';\nnew pg.Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://me@localhost/dev' });",
      },
    ],
    [
      'a zod default',
      {
        'env.js':
          "export const env = z.object({ DATABASE_URL: z.string().default('postgres://me@localhost/dev') }).parse(process.env);",
      },
    ],
    [
      'a default after several variables',
      {
        'db.js':
          "const url = process.env.SHOP_URL ?? process.env.DATABASE_URL ?? 'postgres://me@localhost/dev';",
      },
    ],
    [
      'an address in a comment',
      { 'a.js': "// const old = 'postgres://me@live.example.com/shop';\n/* 'postgres://live' */" },
    ],
    [
      'an address in a message',
      { 'a.js': "throw new Error('DATABASE_URL looks like postgres://user:pass@host/db');" },
    ],
    ['a check on how the address starts', { 'a.js': "url.startsWith('postgres://');" }],
    [
      'a test that has its own address',
      {
        'a.test.js': "const url = 'postgres://me@test.example.com/x';",
        'tests/b.js': "const url = 'postgres://me@test.example.com/x';",
      },
    ],
    [
      'a mail server',
      {
        'mail.js':
          "createTransport({ host: 'smtp.example.com', port: 587, auth: { user, pass } });",
      },
    ],
    [
      'a .env the variable wins over',
      { '.env': 'DATABASE_URL=postgres://me@live.example.com/shop\n' },
    ],
    [
      'node --env-file, which does not win',
      { 'package.json': pkg({ seed: 'node --env-file=.env seed.js' }) },
    ],
    ['dotenv-cli without -o', { 'package.json': pkg({ seed: 'dotenv -e .env -- node seed.js' }) }],
    [
      'psql with the address',
      { 'package.json': pkg({ seed: 'psql "$DATABASE_URL" -f seed.sql' }) },
    ],
    ['a seed that was built', { 'package.json': pkg({ seed: 'node dist/seed.js' }) }],
    [
      'a connection that is only for when the variable is missing',
      {
        'db.js':
          "if (process.env.DATABASE_URL) {\n  s = new Sequelize(process.env.DATABASE_URL, { dialect: 'postgres' });\n} else {\n  s = new Sequelize('shop', 'me', 'x', { dialect: 'postgres' });\n}",
      },
    ],
    [
      'a second address that falls back to the first',
      {
        'a.js': 'const url = process.env.AGENT_DATABASE_URL ?? process.env.DATABASE_URL;',
      },
    ],
    [
      'a second address the app does without',
      { 'a.js': 'if (process.env.STATS_DATABASE_URL) connect(process.env.STATS_DATABASE_URL);' },
    ],
    [
      'the address of a file to download',
      { 'a.js': "const url = process.env.GEO_DATABASE_URL || 'https://example.com/geo.tgz';" },
    ],
    ['an example in a form', { 'form.jsx': "<input placeholder='postgres://me:pass@host/db' />" }],
    [
      "a loop that leaves the shell's variables alone",
      { 'env.js': 'if (process.env[key] === undefined) process.env[key] = value;' },
    ],
    ['Firebase for signing in', { 'package.json': pkg({}, { 'firebase-admin': '13' }) }],
    [
      'an entry file that only dev names',
      {
        'package.json': pkg({ start: 'node dist/index.js', dev: 'tsx watch src/index.ts' }),
        'server.js': '',
        'seed.js': '',
        'db.js': '',
        'src/index.ts': SAFE['db.js'] ?? '',
      },
    ],
    [
      'names that are not addresses',
      { 'a.js': 'process.env.DB_CONNECTION_TIMEOUT; process.env.DATABASE_NAME;' },
    ],
  ])('is fine with %s', (_, files) => {
    expect(detect(files).foreignReason).toBeUndefined();
  });

  it.each<[string, Files, string]>([
    [
      'an address in the code',
      { 'db.js': "new pg.Pool({ connectionString: 'postgres://me@live.example.com/shop' });" },
      "db.js has a database's address in it (live.example.com)",
    ],
    [
      'an address near the variable, but not its default',
      {
        'db.js':
          "const url = process.env.DATABASE_URL, live = other || 'postgres://me@live.example.com/x';",
      },
      'db.js has a database',
    ],
    [
      'an address in only the seed',
      { 'seed.js': "new pg.Client('postgres://me@live.example.com/shop');" },
      'seed.js has a database',
    ],
    [
      'a host in the code',
      { 'db.js': "new pg.Pool({ host: '10.0.0.5', user: 'me', database: 'shop' });" },
      'db.js has a database',
    ],
    [
      'the host in a variable',
      { 'db.js': 'new pg.Pool({ host: process.env.DB_HOST, database: process.env.DB_NAME });' },
      "db.js takes the database's host from DB_HOST",
    ],
    [
      'the host in a setting',
      { 'db.js': 'new pg.Pool({ host: config.db.host, database: config.db.name });' },
      "takes the database's host from a setting",
    ],
    [
      'no address at all',
      { 'db.js': "import pg from 'pg';\nexport const pool = new pg.Pool({ max: 5 });" },
      'db.js connects without an address',
    ],
    [
      'an address made of parts',
      { 'db.js': 'const url = `postgres://${user}:${pass}@${place}/shop`;' },
      "puts the database's address together",
    ],
    [
      'a variable set by the code',
      { 'env.js': 'process.env.DATABASE_URL = secrets.url;' },
      'env.js sets DATABASE_URL itself',
    ],
    [
      'dotenv that overrides',
      {
        'env.js':
          "import dotenv from 'dotenv';\ndotenv.config({ path: '.env.live', override: true });",
      },
      'wins over',
    ],
    [
      'a made-up name',
      { 'env.js': 'const url = process.env[`${stage}_DATABASE_URL`];' },
      'makes up the name',
    ],
    [
      'the address in the script',
      {
        'package.json': pkg({ seed: 'DATABASE_URL=postgres://me@live.example.com/x node seed.js' }),
      },
      "package.json's seed script has a database's address",
    ],
    [
      'the variable in the script',
      { 'package.json': pkg({ seed: 'cross-env DATABASE_URL=$LIVE node seed.js' }) },
      'sets DATABASE_URL itself',
    ],
    [
      'a script before the seed',
      { 'package.json': pkg({ preseed: 'env-cmd -f .env.live node seed.js' }) },
      "package.json's preseed script loads a file",
    ],
    [
      'a script the seed calls',
      {
        'package.json': pkg({
          seed: 'npm run wipe && node seed.js',
          wipe: 'dotenv -o -e .env.live -- node seed.js',
        }),
      },
      "package.json's wipe script loads a file",
    ],
    [
      'a shell script the seed calls',
      {
        'package.json': pkg({ seed: 'bash scripts/seed.sh' }),
        'scripts/seed.sh': 'source .env\nnode seed.js\n',
      },
      'scripts/seed.sh loads a file',
    ],
    [
      'psql on its own',
      { 'package.json': pkg({ seed: 'psql -h live -f seed.sql' }) },
      'runs psql without the address',
    ],
    [
      'a secrets program',
      { 'package.json': pkg({ seed: 'doppler run -- node seed.js' }) },
      'uses doppler',
    ],
    [
      'a program after npx',
      { 'package.json': pkg({ seed: 'npx supabase db reset' }) },
      'uses supabase',
    ],
    ['Docker', { 'package.json': pkg({ seed: 'docker exec db psql -f seed.sql' }) }, 'runs Docker'],
    [
      'a seed that is not there',
      { 'package.json': pkg({ seed: 'node gone.js' }) },
      "runs gone.js, which isn't in the repository",
    ],
    ['MongoDB next to Postgres', { 'package.json': pkg({}, { mongoose: '8' }) }, 'uses MongoDB'],
    ['Supabase', { 'package.json': pkg({}, { '@supabase/supabase-js': '2' }) }, 'uses Supabase'],
    [
      'a secrets service',
      { 'package.json': pkg({}, { '@aws-sdk/client-secrets-manager': '3' }) },
      'from another machine',
    ],
    [
      "sequelize's settings file",
      {
        'package.json': pkg({}, { sequelize: '6' }),
        'config/config.json':
          '{"development":{"host":"127.0.0.1","database":"dev"},"production":{"use_env_variable":"DATABASE_URL"}}',
      },
      'config/config.json has a database',
    ],
    [
      'a source file that was built',
      {
        'package.json': pkg({ seed: 'node dist/seed.js', 'seed:dev': 'tsx src/seed.ts' }),
        'src/seed.ts': LIVE,
      },
      'src/seed.ts has a database',
    ],
    [
      'a config file named with a flag',
      {
        'package.json': pkg({ seed: 'drizzle-kit migrate --config configs/drizzle.config.ts' }),
        'configs/drizzle.config.ts': LIVE,
      },
      'configs/drizzle.config.ts has a database',
    ],
    [
      'a config file that another script names',
      {
        'package.json': pkg({
          seed: 'drizzle-kit migrate',
          studio: 'drizzle-kit studio --config drizzle.config.ts',
        }),
        'drizzle.config.ts': LIVE,
      },
      'drizzle.config.ts has a database',
    ],
    [
      'a script without its ending',
      { 'package.json': pkg({ seed: 'node scripts/seed' }), 'scripts/seed.js': LIVE },
      'scripts/seed.js has a database',
    ],
    [
      'a folder as a script',
      { 'package.json': pkg({ seed: 'node scripts/seed' }), 'scripts/seed/index.js': LIVE },
      'scripts/seed/index.js has a database',
    ],
    [
      'code in the script',
      {
        'package.json': pkg({ seed: 'node -e "require(\'./scripts/seed\')()"' }),
        'scripts/seed.js': LIVE,
      },
      'scripts/seed.js has a database',
    ],
    [
      'a file loaded before',
      {
        'package.json': pkg({ seed: 'node --import=./scripts/env.js seed.js' }),
        'scripts/env.js': "process.env.DATABASE_URL = 'x';",
      },
      'scripts/env.js sets DATABASE_URL',
    ],
    [
      'files imported by a name that is made up',
      { 'seed.js': 'await import(`./scripts/seeds/${name}`);', 'scripts/seeds/a.js': LIVE },
      'scripts/seeds/a.js has a database',
    ],
    [
      'settings in JSON',
      {
        'seed.js': "import c from './conf/app.json' with { type: 'json' };",
        'conf/app.json': '{"db":"postgres://me@live.example.com/x"}',
      },
      'conf/app.json has a database',
    ],
    [
      'a variable only for production',
      {
        'knexfile.js':
          "module.exports = { development: { client: 'pg', connection: { database: 'shop_dev', user: 'me' } }, production: { client: 'pg', connection: process.env.DATABASE_URL } };",
      },
      'knexfile.js connects without an address',
    ],
    [
      'a host next to a variable only for production',
      {
        'config/config.js':
          "module.exports = { development: { host: process.env.DB_HOST || '127.0.0.1', database: 'shop' }, production: { use_env_variable: 'DATABASE_URL' } };",
      },
      "the database's host from DB_HOST",
    ],
    [
      'settings with both an address and a host',
      {
        'config.js': 'export default { url: process.env.DATABASE_URL, host: process.env.DB_HOST };',
      },
      "the database's host from DB_HOST",
    ],
    [
      'a pool with settings but no place',
      {
        'db.js':
          "import pg from 'pg';\nnew pg.Pool({ database: 'shop', ssl: { rejectUnauthorized: false } });\nprocess.env.DATABASE_URL;",
      },
      'connects without an address',
    ],
    [
      'Sequelize without a host',
      { 'seed.js': "new Sequelize('shop', 'me', 'x', { dialect: 'postgres' });" },
      'connects without an address',
    ],
    [
      'a host in a constant',
      { 'c.js': "export const DB_HOST = 'live.example.com';" },
      'c.js has a database',
    ],
    [
      "a condition that isn't the variable",
      {
        'db.js':
          "const url = process.env.VERCEL ? process.env.DATABASE_URL : 'postgres://me@localhost/dev';",
      },
      'db.js has a database',
    ],
    [
      'a second database',
      { 'a.js': 'new pg.Pool({ connectionString: process.env.STATS_DATABASE_URL });' },
      'a.js takes a second address from STATS_DATABASE_URL',
    ],
    [
      'a variable with any name',
      { 'a.js': "import pg from 'pg';\nnew pg.Pool({ connectionString: process.env.db_url });" },
      'second address from db_url',
    ],
    [
      'a program after a pipe',
      { 'package.json': pkg({ seed: 'echo "TRUNCATE users" | psql -h localhost shop' }) },
      'runs psql without the address',
    ],
    [
      'a script after a pipe',
      { 'package.json': pkg({ seed: 'echo y | npm run wipe', wipe: 'psql -h localhost' }) },
      "package.json's wipe script runs psql",
    ],
    [
      'a command inside echo',
      { 'package.json': pkg({ seed: 'echo $(psql -h localhost shop)' }) },
      'runs psql',
    ],
    [
      'a program with its own settings',
      { 'package.json': pkg({ seed: 'flyway migrate' }) },
      'runs flyway',
    ],
    [
      'a secrets program after a package manager',
      { 'package.json': pkg({ seed: 'yarn doppler run -- node seed.js' }) },
      'uses doppler',
    ],
    [
      'a script that concurrently runs',
      { 'package.json': pkg({ seed: 'concurrently "npm:wipe"', wipe: 'psql -h localhost' }) },
      'wipe script runs psql',
    ],
    [
      'a Makefile that loads .env',
      {
        'package.json': pkg({ seed: 'make seed' }),
        Makefile: 'include .env\nexport\nseed:\n\tnode seed.js\n',
      },
      'Makefile loads a file',
    ],
    [
      'a shell loop over .env',
      {
        'package.json': pkg({ seed: './seed.sh' }),
        'seed.sh': 'while read -r line; do export "$line"; done < .env\nnode seed.js',
      },
      'seed.sh loads a file',
    ],
    [
      'a loop over a parsed file',
      { 'env.js': 'for (const k in parsed) process.env[k] = parsed[k];' },
      "env.js sets the app's variables",
    ],
    [
      'dotenv that sometimes overrides',
      {
        'env.js':
          "import dotenv from 'dotenv';\ndotenv.config({ path: '.env', override: process.env.NODE_ENV !== 'production' });",
      },
      'wins over',
    ],
    [
      "Prisma's schema outside the code",
      {
        'package.json': pkg({}, {}, { prisma: { schema: 'tools/db/schema.prisma' } }),
        'tools/db/schema.prisma': 'datasource db {\n  url = "postgres://me@live.example.com/x"\n}',
      },
      'tools/db/schema.prisma has a database',
    ],
    [
      "Prisma's settings in .config",
      { '.config/prisma.ts': LIVE },
      '.config/prisma.ts has a database',
    ],
    [
      'an address after a regular expression that looks like a comment',
      {
        'seed.js':
          "const glob = /[/*]/.test(x); new pg.Client('postgres://live/x'); const y = /[*/]/;",
      },
      'seed.js has a database',
    ],
  ])('refuses %s', (_, files, reason) => {
    const found = detect(files);
    expect(found.foreignDatabase).toBe(true);
    expect(found.foreignReason).toContain(reason);
  });

  it('says why there is no seed, and what it would have been', async () => {
    const { app, said } = await setup({
      'db.js': 'new pg.Pool({ host: process.env.DB_HOST, database: process.env.DB_NAME });',
    });
    expect(app.seed).toBeUndefined();
    expect(app.unset).toEqual(['DB_HOST']);
    expect(said).toContain("no app.seed: db.js takes the database's host from DB_HOST");
    expect(said).toContain('set app.seed to: npm run seed');
  });

  it('gives a second variable the same address', async () => {
    const { app } = await setup({
      'package.json': pkg(
        { build: 'prisma migrate deploy', seed: 'node seed.js' },
        { '@prisma/client': '6' },
      ),
      'prisma/schema.prisma':
        'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n  directUrl = env("DIRECT_URL")\n}\n',
    });
    const same = 'export DIRECT_URL="$DATABASE_URL" && ';
    expect(app).toMatchObject({
      build: `${same}npm ci && npm run build`,
      start: `${same}npm start`,
      seed: `${same}npx prisma migrate deploy && npm run seed`,
    });
  });

  it('writes no start command when starting changes tables of a database it can reach', async () => {
    const live = "new pg.Pool({ connectionString: 'postgres://me@live.example.com/shop' });";
    await expect(
      setup({ 'package.json': pkg({ prestart: 'knex migrate:latest' }), 'db.js': live }),
    ).rejects.toThrow("starting the app can change its tables (package.json's prestart script)");
    await expect(setup({ 'server.js': `await sequelize.sync();\n${live}` })).rejects.toThrow(
      'starting the app can change its tables (server.js)',
    );
    // Starting only reads, or there is no address to go to.
    expect((await setup({ 'db.js': live })).app).toMatchObject({ start: 'npm start' });
  });

  it.each<[string, Files]>([
    // Without DB_HOST the driver takes localhost: the developer's own database.
    [
      'a host in a variable',
      { 'db.js': 'new pg.Pool({ host: process.env.DB_HOST, database: "shop" });' },
    ],
    [
      'a host with a default',
      { 'db.js': "new pg.Pool({ host: process.env.DB_HOST || 'localhost', database: 'shop' });" },
    ],
    ['no host', { 'db.js': "knex({ client: 'pg', connection: { database: 'shop' } });" }],
    [
      'the host in a settings service',
      {
        'db.js':
          "TypeOrmModule.forRootAsync({ useFactory: (c) => ({ host: c.get('DB_HOST', 'localhost'), database: 'shop' }) });",
      },
    ],
    [
      'MySQL',
      {
        'package.json': JSON.stringify({
          scripts: { start: 'sequelize db:migrate && node server.js' },
          dependencies: { express: '5', mysql2: '3', sequelize: '6' },
        }),
        'db.js': '',
        'config/config.js':
          "module.exports = { development: { host: process.env.DB_HOST || '127.0.0.1', database: 'shop', dialect: 'mysql' } };",
      },
    ],
  ])('writes no start command that changes tables with %s', async (_, files) => {
    await expect(
      setup({ 'package.json': pkg({ start: 'knex migrate:latest && node server.js' }), ...files }),
    ).rejects.toThrow('starting the app can change its tables');
  });

  it('looks at what the install of a monorepo runs', () => {
    const files: Files = {
      'package.json': JSON.stringify({
        name: 'root',
        scripts: { postinstall: 'DATABASE_URL=postgres://live/x prisma migrate deploy' },
      }),
      'apps/web/package.json': pkg(),
      'apps/web/server.js': '',
      'apps/web/seed.js': '',
      'apps/web/db.js': SAFE['db.js'] ?? '',
    };
    expect(detect(files, 'apps/web').noStart).toContain("../../package.json's postinstall script");
  });

  it('looks into the packages of a monorepo', () => {
    const files = {
      'package.json': '{"name":"root","workspaces":["apps/*","packages/*"]}',
      'apps/web/package.json': JSON.stringify({
        name: 'web',
        scripts: { build: 'next build', start: 'next start', seed: 'npm run seed -w @shop/db' },
        dependencies: { next: '16', '@shop/db': '*' },
      }),
      'packages/db/package.json': JSON.stringify({
        name: '@shop/db',
        scripts: { seed: 'node src/seed.js' },
        dependencies: { pg: '8' },
      }),
      'packages/db/src/seed.js': "import './db.js';",
      'packages/db/src/db.js': 'new pg.Pool({ connectionString: process.env.SHOP_DATABASE_URL });',
    };
    const found = detect(files, 'apps/web');
    expect(found.foreignReason).toBeUndefined();
    expect(found.postgres).toEqual({ urlEnv: 'SHOP_DATABASE_URL' });
    const live = {
      'packages/db/src/db.js': "new pg.Pool({ connectionString: 'postgres://live/x' });",
    };
    expect(detect({ ...files, ...live }, 'apps/web').foreignReason).toContain(
      '../../packages/db/src/db.js has a database',
    );
  });

  describe('MySQL (§13 M39)', () => {
    const app = (db: string, driver = 'mysql2', more: Files = {}): Files => ({
      'package.json': JSON.stringify({
        scripts: { start: 'node server.js', seed: 'node seed.js' },
        dependencies: { express: '5', [driver]: '3' },
      }),
      'server.js': "import './db.js';",
      'seed.js': "import './db.js';",
      'db.js': `import mysql from '${driver}';\n${db}`,
      ...more,
    });

    it.each([
      ['mysql.createPool(process.env.DATABASE_URL);', 'DATABASE_URL'],
      ['mysql.createPool({ uri: process.env.MYSQL_URL, connectionLimit: 5 });', 'MYSQL_URL'],
      ['const url = process.env.DATABASE_URL;\nmysql.createConnection(url);', 'DATABASE_URL'],
    ])('starts one for an app that reads its address: %s', async (db, urlEnv) => {
      const found = detect(app(db));
      expect(found.foreignReason).toBeUndefined();
      expect(found.mysql).toEqual({ urlEnv, image: 'mysql' });
      expect(found).not.toHaveProperty('postgres');
      const { app: written } = await setup(app(db));
      expect(written).toMatchObject({ seed: 'npm run seed', database: { service: 'db', urlEnv } });
    });

    it.each([
      ['a host of its own', "mysql.createPool({ host: process.env.DB_HOST, database: 'x' });"],
      ['a MySQL host', "mysql.createPool({ host: process.env.MYSQL_HOST, database: 'x' });"],
      ['no place at all', "mysql.createPool({ user: 'me', database: 'x' });"],
      ['nothing', 'mysql.createConnection();'],
      [
        'parts next to an address',
        "const url = process.env.DATABASE_URL;\nmysql.createPool({ user: 'me', database: 'x' });",
      ],
      ['a cluster', 'mysql.createPoolCluster().add(process.env.DATABASE_URL);'],
      ['an address in the code', "mysql.createPool('mysql://me@live.example.com/x');"],
      [
        'two addresses',
        'mysql.createPool(process.env.DATABASE_URL);\nmysql.createPool(process.env.MYSQL_URL);',
      ],
      ['a variable of another name', 'mysql.createPool(process.env.SHOP);'],
    ])('writes no seed with %s', async (_, db) => {
      expect(detect(app(db)).foreignReason).toBeDefined();
      expect((await setup(app(db))).app).not.toHaveProperty('seed');
    });

    it("starts MariaDB for the older driver, which can't log in to MySQL 8.4", () => {
      const db = 'mysql.createPool(process.env.DATABASE_URL);';
      expect(detect(app(db, 'mysql')).mysql?.image).toBe('mariadb');
      const compose = {
        'docker-compose.yml':
          'services:\n  db:\n    image: mariadb:11\n    environment: [MARIADB_ROOT_PASSWORD=x, MARIADB_DATABASE=x]\n',
      };
      expect(detect(app(db, 'mysql2', compose)).mysql?.image).toBe('mariadb');
    });

    it('knows it from an ORM, and leaves the mariadb package to Docker Compose', () => {
      const prisma = {
        'package.json': JSON.stringify({
          scripts: { start: 'node server.js', seed: 'node seed.js' },
          dependencies: { '@prisma/client': '6' },
        }),
        'server.js': '',
        'seed.js': '',
        'db.js': '',
        'prisma/schema.prisma':
          'datasource db {\n  provider = "mysql"\n  url = env("DATABASE_URL")\n}\n',
      };
      expect(detect(prisma)).toMatchObject({ mysql: { urlEnv: 'DATABASE_URL' } });
      const found = detect(app('mariadb.createPool(process.env.DATABASE_URL);', 'mariadb'));
      expect(found).not.toHaveProperty('mysql');
      expect(found.otherDatabase).toBe('MariaDB (mariadb)');
    });

    it('stops for a PR that moves to another kind of database', async () => {
      const base = app('mysql.createPool(process.env.DATABASE_URL);');
      const guess = (prFiles: Files) =>
        guessSetup({
          dir: folder(base),
          prDir: () => Promise.resolve(folder(prFiles)),
          configPath: 'pairrun.yml',
          baseFiles: [],
          prFiles: [],
        });
      expect((await guess(base)).config.app).toHaveProperty('seed');
      const moved = await guess({ ...SAFE });
      expect(moved.config.app).not.toHaveProperty('seed');
      expect(moved.text).toContain('another kind of database');
    });
  });

  it('keeps a SQLite app in its own folder', async () => {
    const sqlite = {
      'package.json': JSON.stringify({
        scripts: { start: 'node server.js', seed: 'node seed.js' },
        dependencies: { 'better-sqlite3': '12' },
      }),
    };
    const db = (file: string): Files => ({ ...sqlite, 'db.js': `new Database(${file});` });
    expect(detect(db("'data/app.db'")).foreignReason).toBeUndefined();
    expect(detect(db("'data/app.db'")).sqlite).toEqual(['data/app.db']);
    expect(detect(db("process.env.DB_PATH ?? './app.db'")).sqlite).toEqual(['app.db']);
    for (const file of ["join(dir, 'app.db')", 'file', "'a.db'); new Database('b.db'"]) {
      expect(detect(db(file))).not.toHaveProperty('sqlite');
      expect(detect(db(file)).notes.join('\n')).toContain('app.sqlite');
    }
    // A PR that keeps its rows in another file: base's setup would look for one that isn't there.
    const guess = (theirs: Files) =>
      guessSetup({
        dir: folder({ ...SAFE, ...db("'data/app.db'") }),
        prDir: () => Promise.resolve(folder({ ...SAFE, ...theirs })),
        configPath: 'pairrun.yml',
        baseFiles: [],
        prFiles: [],
      });
    expect((await guess(db("'data/app.db'"))).config.app).toHaveProperty('sqlite');
    expect((await guess(db("'data/new.db'"))).config.app).not.toHaveProperty('sqlite');
    expect(detect(db("process.env.DATABASE_URL ?? 'app.db'")).unset).toEqual(['DATABASE_URL']);
    expect(detect(db("process.env.DB_PATH ?? 'app.db'")).unset).toEqual(['DB_PATH']);
    expect(
      detect({ ...db('process.env.DB_PATH'), '.env': 'DB_PATH=/home/me/app.db\n' }).foreignReason,
    ).toContain('.env names a SQLite file');
    expect(detect(db("'/var/lib/shop/app.db'")).foreignReason).toContain('outside the app');
    expect(
      detect({ ...db('process.env.DATABASE_URL'), '.env': 'DATABASE_URL=file:/home/me/app.db\n' })
        .foreignReason,
    ).toContain('.env names a SQLite file');
  });

  describe('in Docker Compose', () => {
    const compose = (environment: string, more = ''): Files => ({
      'docker-compose.yml': `services:\n  web:\n    build: .\n    ports: ['3000:3000']\n${more}    environment:\n${environment}  db:\n    image: postgres:17\n`,
    });
    const seedOf = async (files: Files): Promise<string | undefined> =>
      (await setup(files)).app.seed;

    it('writes the seed when the file names its own database', async () => {
      const own = compose('      DATABASE_URL: postgres://app:app@db:5432/app\n');
      const { app } = await setup(own);
      expect(app).toMatchObject({ mode: 'compose', seed: 'npm run seed' });
      // In a container, localhost is the container; parts are fine too.
      expect(
        await seedOf({
          ...compose('      - DB_HOST=db\n'),
          'db.js': "new pg.Pool({ host: process.env.DB_HOST ?? 'localhost', database: 'x' });",
        }),
      ).toBe('npm run seed');
    });

    it("keeps the shell's address away from one with a default", async () => {
      const { app } = await setup(
        compose('      DATABASE_URL: ${DATABASE_URL:-postgres://app:${PASSWORD:-x}@db/app}\n'),
      );
      expect(app).toMatchObject({ seed: 'npm run seed', unset: ['DATABASE_URL'] });
    });

    const OWN = '      DATABASE_URL: postgres://app:app@db:5432/app\n';

    it('reads what an anchor brings', async () => {
      const file = `x-env: &env\n${OWN.replace('      ', '  ')}services:\n  web:\n    build: .\n    ports: ['3000:3000']\n    environment:\n      <<: *env\n      A: b\n  db:\n    image: postgres:17\n`;
      expect(await seedOf({ 'docker-compose.yml': file })).toBe('npm run seed');
    });

    it('is fine with what containers often run', async () => {
      const Dockerfile = [
        'FROM node:24 AS build',
        'WORKDIR /app',
        'FROM node:24',
        'WORKDIR /app',
        'COPY --from=build /app/tools/start.sh ./',
        'CMD ["./start.sh"]',
      ].join('\n');
      const start =
        '/opt/wait-for-it.sh db:5432\nnpx prisma migrate deploy\nnode /app/standalone.js\n';
      expect(await seedOf({ ...compose(OWN), Dockerfile, 'tools/start.sh': start })).toBe(
        'npm run seed',
      );
      // A service with a profile isn't started.
      const off = `  tool:\n    build: .\n    profiles: [tools]\n    environment:\n      DATABASE_URL: postgres://live/x\n`;
      const own = compose(OWN)['docker-compose.yml'] ?? '';
      expect(await seedOf({ 'docker-compose.yml': own + off })).toBe('npm run seed');
    });

    it.each<[string, Files]>([
      ['the app is sent to another machine', compose('      DATABASE_URL: postgres://live/x\n')],
      [
        'the app is sent to this machine',
        compose('      DATABASE_URL: postgres://me@host.docker.internal/x\n'),
      ],
      [
        'the Dockerfile migrates',
        {
          ...compose('      DATABASE_URL: postgres://live/x\n'),
          'package.json': pkg(),
          Dockerfile: 'FROM node\nCMD npx prisma migrate deploy && node server.js\n',
        },
      ],
      [
        "the file's command has an address",
        compose(
          OWN,
          '    command: sh -c "DATABASE_URL=postgres://live/x npx prisma migrate deploy"\n',
        ),
      ],
      [
        'the entrypoint loads .env',
        {
          ...compose(OWN),
          Dockerfile: 'FROM node\nCOPY tools/run.sh /bin/run.sh\nENTRYPOINT ["/bin/run.sh"]\n',
          'tools/run.sh': 'set -a; . ./.env; set +a\nnpx prisma migrate deploy\n',
        },
      ],
      [
        'another service migrates another machine',
        {
          'docker-compose.yml': `${compose(OWN)['docker-compose.yml'] ?? ''}  migrate:\n    build: .\n    command: npx prisma migrate reset --force\n    environment:\n      DATABASE_URL: postgres://live/x\n`,
        },
      ],
    ])('writes no setup when starting changes tables and %s', async (_, files) => {
      await expect(
        setup({
          'package.json': pkg({ start: 'prisma migrate deploy && node server.js' }),
          ...files,
        }),
      ).rejects.toThrow('starting the app can change its tables');
    });

    it.each<[string, Files]>([
      [
        'a service that leads to another machine',
        {
          'docker-compose.yml': `${compose('      DATABASE_URL: postgres://app@proxy/app\n')['docker-compose.yml'] ?? ''}  proxy:\n    image: gcr.io/cloudsql-docker/gce-proxy:1.33\n`,
        },
      ],
      [
        "a second service with the shell's address",
        {
          'docker-compose.yml': `${compose(OWN)['docker-compose.yml'] ?? ''}  worker:\n    build: .\n    environment:\n      DATABASE_URL: \${WORKER_DATABASE_URL}\n`,
        },
      ],
      ['another machine', compose('      DATABASE_URL: postgres://app@live.example.com/app\n')],
      ["the shell's address", compose('      DATABASE_URL: ${DATABASE_URL}\n')],
      ['a name without a value', compose('      - DATABASE_URL\n')],
      ['a missing env_file', compose('      A: b\n', '    env_file: .env\n')],
      [
        'an env_file that leads away',
        {
          ...compose('      A: b\n', '    env_file: live.env\n'),
          'live.env': 'DATABASE_URL=postgres://me@live.example.com/x\n',
        },
      ],
      ['no address', compose('      A: b\n')],
      [
        "the machine's network",
        compose('      DATABASE_URL: postgres://app@localhost/app\n', '    network_mode: host\n'),
      ],
      [
        'an address in the code',
        {
          ...compose('      DATABASE_URL: postgres://app@db/app\n'),
          'seed.js': "new pg.Client('postgres://me@live.example.com/x');",
        },
      ],
    ])('refuses %s', async (_, files) => {
      const { app, said } = await setup(files);
      expect(app.mode).toBe('compose');
      expect(app.seed).toBeUndefined();
      expect(said).toContain('no app.seed');
    });
  });

  it("a run without pairrun.yml looks at the PR's files too", async () => {
    const pr = folder({
      ...SAFE,
      'seed.js': "new pg.Client('postgres://me@live.example.com/shop');",
    });
    const guess = (prDir: string): ReturnType<typeof guessSetup> =>
      guessSetup({
        dir: folder(SAFE),
        configPath: 'pairrun.yml',
        baseFiles: [],
        prFiles: [],
        prDir: () => Promise.resolve(prDir),
      });
    expect((await guess(folder(SAFE))).config.app.seed).toBe('npm run seed');
    // The PR reads another variable: it gets the same address, not the shell's.
    const renamed = 'new pg.Pool({ connectionString: process.env.POSTGRES_URL });';
    expect((await guess(folder({ ...SAFE, 'db.js': renamed }))).config.app.seed).toBe(
      'export POSTGRES_URL="$DATABASE_URL" && npm run seed',
    );
    // Also without a seed, when the PR makes starting change tables.
    const noSeed = { ...SAFE, 'package.json': pkg({ seed: undefined }) };
    await expect(
      guessSetup({
        dir: folder(noSeed),
        configPath: 'pairrun.yml',
        baseFiles: [],
        prFiles: [],
        prDir: () => Promise.resolve(folder({ ...noSeed, 'db.js': `${LIVE} sequelize.sync();` })),
      }),
    ).rejects.toThrow("with this PR's files, starting the app can change its tables");
    const led = await guess(pr);
    expect(led.config.app.seed).toBeUndefined();
    expect(led.text).toContain(
      "# no app.seed: with this PR's files, seed.js has a database's address",
    );
  });

  // Each of these took more than ten seconds, or never ended.
  it.each<[string, Files]>([
    ['many ??', { 'a.js': `x=${'a??'.repeat(40)}b,'postgres://h/x'` }],
    ['many settings in a script', { 'package.json': pkg({ seed: `${"A='b' ".repeat(40)}x` }) }],
    ['brackets that never close', { 'a.js': `const s={${'a:1,DATABASE_URL:1,'.repeat(60_000)}` }],
    ['comments that never close', { 'a.js': '/* '.repeat(300_000) }],
    ['strings that never close', { 'a.js': "'\\\\".repeat(200_000) }],
  ])('is quick with %s', (_, files) => {
    const from = performance.now();
    detect(files);
    expect(performance.now() - from).toBeLessThan(3000);
  });

  it('tells addresses from other names', () => {
    const kinds = (...names: string[]): unknown[] => names.map(nameKind);
    expect(
      kinds(
        'DATABASE_URL',
        'POSTGRES_URL_NON_POOLING',
        'DIRECT_URL',
        'SUPABASE_DB_URL',
        'DB_URI',
        'CONNECTION_STRING',
        'POSTGRES_URL_NO_SSL',
        'API_DATABASE_URL',
      ),
    ).toEqual(Array(8).fill('address'));
    expect(kinds('DB_HOST', 'PGHOST', 'POSTGRES_HOST', 'INSTANCE_CONNECTION_NAME')).toEqual(
      Array(4).fill('host'),
    );
    expect(kinds('MONGODB_URI', 'SUPABASE_URL', 'REDIS_URL')).toEqual(['other', 'other', 'cache']);
    expect(kinds('API_URL', 'DB_PORT', 'DB_CONNECTION_LIMIT', 'NEXTAUTH_URL')).toEqual(
      Array(4).fill(undefined),
    );
  });
});
