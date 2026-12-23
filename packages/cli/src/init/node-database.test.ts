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
    const parts = 'new pg.Pool({ host: process.env.DB_HOST, database: "shop" });';
    expect(
      (await setup({ 'package.json': pkg({ prestart: 'knex migrate:latest' }), 'db.js': parts }))
        .app,
    ).toMatchObject({ start: 'npm start', unset: ['DB_HOST'] });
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

  it('keeps a SQLite app in its own folder', () => {
    const sqlite = {
      'package.json': JSON.stringify({
        scripts: { start: 'node server.js', seed: 'node seed.js' },
        dependencies: { 'better-sqlite3': '12' },
      }),
    };
    const db = (file: string): Files => ({ ...sqlite, 'db.js': `new Database(${file});` });
    expect(detect(db("'data/app.db'")).foreignReason).toBeUndefined();
    expect(detect(db("process.env.DATABASE_URL ?? 'app.db'")).unset).toEqual(['DATABASE_URL']);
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

    it.each<[string, Files]>([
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
    const led = await guess(pr);
    expect(led.config.app.seed).toBeUndefined();
    expect(led.text).toContain(
      "# no app.seed: with this PR's files, seed.js has a database's address",
    );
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
      ),
    ).toEqual(Array(6).fill('address'));
    expect(kinds('DB_HOST', 'PGHOST', 'POSTGRES_HOST')).toEqual(Array(3).fill('host'));
    expect(kinds('MONGODB_URI', 'SUPABASE_URL', 'REDIS_URL')).toEqual(['other', 'other', 'cache']);
    expect(kinds('API_URL', 'DB_PORT', 'DB_CONNECTION_LIMIT', 'NEXTAUTH_URL')).toEqual(
      Array(4).fill(undefined),
    );
  });
});
