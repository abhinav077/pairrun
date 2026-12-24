import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { type Detection, detectProject, isDevServer } from './detect.js';
import { guessSetup } from './guess.js';

const ROOT = join(import.meta.dirname, '../../../..');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-rails-'));
  dirs.push(dir);
  for (const [path, text] of Object.entries({ '.git/HEAD': '', ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** A Gemfile.lock with these gems, `name` or `name version`. */
const lock = (...gems: string[]): string =>
  `GEM\n  remote: https://rubygems.org/\n  specs:\n${gems
    .map((gem) => gem.split(' '))
    .map(([name = '', version = '1.0.0']) => `    ${name} (${version})\n      rack (>= 2)\n`)
    .join('')}\nPLATFORMS\n  x86_64-linux\n\nDEPENDENCIES\n  rails\n`;
const RAILS = ['rails 8.1.4.1', 'pg 1.7.1', 'puma 8.2.0', 'propshaft 1.3.2'];
const POSTGRES = `default: &default
  adapter: postgresql
  max_connections: <%= ENV.fetch("RAILS_MAX_THREADS") { 5 } %>
development:
  <<: *default
  database: shop_development
production:
  <<: *default
  database: shop_production
`;
const APP = {
  Gemfile: 'source "https://rubygems.org"\ngem "rails"\ngem "pg"\ngem "puma"\n',
  'Gemfile.lock': lock(...RAILS),
  'bin/rails': '#!/usr/bin/env ruby\n',
  'config.ru': '',
  'config/application.rb': 'module Shop\n  class Application < Rails::Application\n  end\nend\n',
  'config/environments/production.rb':
    'Rails.application.configure do\n  # config.force_ssl = true\nend\n',
  'config/database.yml': POSTGRES,
  'db/schema.rb': 'ActiveRecord::Schema.define(version: 1) do\nend\n',
  'config/routes.rb':
    'Rails.application.routes.draw do\n  get "up" => "rails/health#show", as: :rails_health_check\nend\n',
};
/** Files of `APP`, with some changed, added, or (undefined) taken away. */
function files(changes: Record<string, string | undefined>): Record<string, string> {
  const all: Record<string, string | undefined> = { ...APP, ...changes };
  return Object.fromEntries(
    Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined),
  );
}
const app = (changes: Record<string, string | undefined> = {}): Detection =>
  detectProject(folder(files(changes)));
const notes = (detection: Detection): string => detection.notes.join('\n');
const guess = (from: Record<string, string>): ReturnType<typeof guessSetup> =>
  guessSetup({
    dir: folder(from),
    configPath: 'pairrun.yml',
    baseFiles: Object.keys(from),
    prFiles: Object.keys(from),
  });

const PRODUCTION = 'RAILS_ENV=production SECRET_KEY_BASE=pairrun-test-key-only-not-secret';
const INSTALL = `bundle config set --local path vendor/bundle && bundle config set --local without 'development test' && bundle install`;
const PLAIN_HTTP = `echo 'Rails.application.config.tap { |c| c.force_ssl = c.assume_ssl = false; c.hosts.clear; c.session_options = c.session_options.to_h.merge(:secure => false) }' > config/initializers/zz_pairrun.rb`;

describe('Rails (§13 M34)', () => {
  it('reads the example', () => {
    const found = detectProject(join(ROOT, 'examples/rails-events'));
    const cache = 'CACHE_DATABASE_URL="${DATABASE_URL}_cache"';
    expect(found).toMatchObject({
      framework: 'Rails',
      build: `${INSTALL} && ${PLAIN_HTTP} && ${PRODUCTION} bin/rails assets:precompile`,
      start: `${cache} ${PRODUCTION} bin/rails server -b 127.0.0.1 -p $PORT`,
      migrate: `${cache} ${PRODUCTION} bin/rails db:prepare`,
      health: '/up',
      postgres: { urlEnv: 'DATABASE_URL', fromSpans: true },
      envExample: [],
    });
    expect(found).not.toHaveProperty('seed');
    expect(isDevServer(found.start ?? '')).toBe(false);
    expect(found.notes).toEqual([expect.stringContaining('zz_pairrun.rb')]);
  });

  it('works out a whole setup with nobody to ask', async () => {
    const setup = await guess(files({}));
    expect(setup).toMatchObject({ framework: 'Rails', pages: ['/'], envExample: [] });
    expect(setup.config.app).toMatchObject({
      mode: 'commands',
      build: `${INSTALL} && ${PRODUCTION} bin/rails assets:precompile`,
      ready: '/up',
      services: 'docker-compose.pairrun-db.yml',
      seed: `${PRODUCTION} bin/rails db:prepare`,
      database: { service: 'db', urlEnv: 'DATABASE_URL' },
    });
  });

  it('is only Rails with a Gemfile and a Rails application', () => {
    expect(app({ Gemfile: undefined })).not.toHaveProperty('framework');
    // Sinatra, or an engine: a Gemfile and a config.ru, no Rails application.
    expect(app({ 'config/application.rb': undefined })).not.toHaveProperty('framework');
    expect(app({ 'bin/rails': undefined }).start).toContain(' bundle exec rails server ');
  });

  it('is Rails with a package.json too, and installs its packages only for the assets', () => {
    const json = JSON.stringify({ scripts: { build: 'esbuild', start: 'node x.js' } });
    const plain = app({ 'package.json': json });
    expect(plain.framework).toBe('Rails');
    expect(plain).not.toHaveProperty('packageManager');
    expect(plain.build).not.toContain('npm');
    const build = (changes: Record<string, string>, ...gems: string[]): string =>
      app({ 'package.json': json, 'Gemfile.lock': lock(...RAILS, ...gems), ...changes }).build ??
      '';
    const assets = `${PRODUCTION} bin/rails assets:precompile`;
    expect(build({}, 'jsbundling-rails')).toBe(`${INSTALL} && npm install && ${assets}`);
    expect(build({ 'package-lock.json': '{}' }, 'vite_rails')).toContain(` && npm ci && ${assets}`);
    expect(build({ 'yarn.lock': '# yarn lockfile v1\n' }, 'cssbundling-rails')).toContain(
      ` && yarn install --frozen-lockfile && ${assets}`,
    );
    expect(build({ 'package.json': '{"dependencies":{"trix":"2"}}' })).toContain('npm install');
  });

  it('gets the package managers that GitHub does not have', () => {
    const build = (json: object, more: Record<string, string>): string =>
      app({
        'package.json': JSON.stringify(json),
        'Gemfile.lock': lock(...RAILS, 'jsbundling-rails'),
        ...more,
      }).build ?? '';
    const tool = (name: string): string =>
      `npm install --no-save --prefix tmp/pairrun-tools ${name} && export PATH="$PWD/tmp/pairrun-tools/node_modules/.bin:$PATH"`;
    expect(build({}, { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" })).toContain(
      `${tool('pnpm@10')} && pnpm install --frozen-lockfile &&`,
    );
    const berry = { 'yarn.lock': '# header\n\n__metadata:\n  version: 8\n' };
    expect(build({ packageManager: 'yarn@4.19.0+sha512.a' }, berry)).toContain(
      `${tool('@yarnpkg/cli-dist@4.19.0')} && yarn install --immutable &&`,
    );
    expect(build({}, berry)).toContain(tool('@yarnpkg/cli-dist@4'));
    expect(build({ packageManager: 'yarn@1.22.22' }, { 'yarn.lock': '' })).not.toContain('tools');
    expect(build({}, { 'bun.lock': '{}' })).toContain(`${tool('bun@latest')} && bun install`);
  });

  it('builds assets with any of the asset gems, and none for an API', () => {
    const build = (gem: string): string =>
      app({ 'Gemfile.lock': lock('rails 8.1.4.1', 'pg', 'puma', gem) }).build ?? '';
    for (const gem of ['propshaft', 'sprockets-rails', 'vite_rails', 'shakapacker']) {
      expect(build(gem), gem).toContain('assets:precompile');
    }
    expect(build('rack-cors')).toBe(INSTALL);
  });

  it('works without a Gemfile.lock, and says so', () => {
    expect(notes(app())).not.toContain('Gemfile.lock');
    const bare = app({ 'Gemfile.lock': undefined, 'app/assets/a.css': '' });
    expect(notes(bare)).toContain('there is no Gemfile.lock');
    expect(bare.build).toContain('assets:precompile');
    expect(bare.migrate).toContain('db:prepare');
    const gemfile = 'gem "rails", "~> 7.0.8"\n# gem "pg"\ngem "mysql2"\n';
    const old = app({
      'Gemfile.lock': undefined,
      Gemfile: gemfile,
      'config/database.yml': undefined,
    });
    expect(old.migrate).toContain('db:schema:load db:seed');
    expect(old.mysql).toEqual({ urlEnv: 'DATABASE_URL', image: 'mysql' });
  });

  it("loads the schema and the seeds itself before Rails 7.1, whose db:prepare doesn't", () => {
    const old = app({
      'Gemfile.lock': lock('rails 7.0.8', 'pg', 'puma'),
      'config/environments/production.rb':
        'config.public_file_server.enabled = ENV["RAILS_SERVE_STATIC_FILES"].present?\nif ENV["RAILS_LOG_TO_STDOUT"].present?\n',
    });
    const settings = `${PRODUCTION} RAILS_SERVE_STATIC_FILES=true RAILS_LOG_TO_STDOUT=true`;
    expect(old.migrate).toBe(`${settings} bin/rails db:schema:load db:seed`);
    // An app without either file has only its migrations.
    const bare = app({
      'Gemfile.lock': lock('rails 7.0.8', 'pg', 'puma'),
      'db/schema.rb': undefined,
    });
    expect(bare.migrate).toBe(`${PRODUCTION} bin/rails db:migrate db:seed`);
    expect(old.start).toBe(`${settings} bin/rails server -b 127.0.0.1 -p $PORT`);
  });

  it('turns off HTTPS and the allowed hosts, wherever they are set', () => {
    expect(app().build).not.toContain('zz_pairrun');
    for (const [file, text] of [
      ['config/environments/production.rb', '  config.force_ssl = true\n'],
      ['config/environments/production.rb', '  config.assume_ssl = ENV["TLS"] == "true"\n'],
      ['config/application.rb', 'class A < Rails::Application\n config.hosts << "x.example"\nend'],
      ['config/initializers/1_hosts.rb', 'Rails.application.configure { config.hosts << "x" }'],
      [
        'config/initializers/session_store.rb',
        "Rails.application.config.session_store :cookie_store, key: '_s', secure: Rails.env.production?\n",
      ],
      [
        'config/application.rb',
        'class A < Rails::Application\n config.session_store :active_record_store,\n  :secure => !!SETTINGS[:ssl]\nend',
      ],
    ] as const) {
      const found = app({ [file]: text });
      expect(found.build, text).toContain(` && ${PLAIN_HTTP} && `);
      expect(notes(found)).toContain('asks for HTTPS');
    }
    const plain =
      "Rails.application.config.session_store :cookie_store, key: '_s', secure: false\n";
    expect(app({ 'config/initializers/session_store.rb': plain }).build).not.toContain('zz_pair');
  });

  it('gives each of several databases its own, and a replica the same one', () => {
    const several = app({
      'config/database.yml': `default: &default
  adapter: postgresql
production:
  primary: &primary
    <<: *default
    database: shop
    password: <%= ENV["SHOP_PASSWORD"] %>
  primary_replica:
    <<: *primary
    replica: true
  cache:
    <<: *primary
    migrations_paths: db/cache_migrate
  queue:
    <<: *primary
    url: <%= ENV["JOBS_URL"] %>
  local:
    adapter: sqlite3
    database: storage/local.sqlite3
`,
    });
    expect(several.start).toBe(
      `PRIMARY_REPLICA_DATABASE_URL="\${DATABASE_URL}" CACHE_DATABASE_URL="\${DATABASE_URL}_cache" JOBS_URL="\${DATABASE_URL}_queue" ${PRODUCTION} bin/rails server -b 127.0.0.1 -p $PORT`,
    );
    expect(several.postgres).toEqual({ urlEnv: 'DATABASE_URL' });
    const first = app({
      'config/database.yml':
        'production:\n  main:\n    adapter: postgresql\n  cache:\n    adapter: postgresql\n',
    });
    expect(first.postgres).toEqual({ urlEnv: 'MAIN_DATABASE_URL' });
    expect(first.start).toContain('CACHE_DATABASE_URL="${MAIN_DATABASE_URL}_cache" ');
  });

  it("finds the database's kind and address in a file full of Ruby", () => {
    const yml = (text: string): Detection => app({ 'config/database.yml': text });
    const url = (value: string): unknown =>
      yml(`production:\n  adapter: postgresql\n  url: <%= ${value} %>\n`).postgres;
    expect(url("ENV['MAIN_URL']")).toEqual({ urlEnv: 'MAIN_URL' });
    // The first one: a shell that has it would win over DATABASE_URL.
    expect(url('ENV.fetch("NEW_URL", ENV["DATABASE_URL"])')).toEqual({ urlEnv: 'NEW_URL' });
    // Settings that hold a list aren't databases.
    const variables = `production:\n  adapter: <%= ENV["ADAPTER"] || "postgresql" %>\n  variables:\n    statement_timeout: <%= 1 %>\n`;
    expect(yml(variables).postgres).toEqual({ urlEnv: 'DATABASE_URL' });
    expect(yml('<% if true %>\nproduction:\n  adapter: trilogy\n<% end %>\n')).not.toHaveProperty(
      'postgres',
    );
    const none = yml('development:\n  adapter: postgresql\n# production:\n');
    expect(none.postgres).toEqual({ urlEnv: 'DATABASE_URL' });
    // Twice the same key, as some files have.
    expect(
      yml(
        'a: &a\n  adapter: postgresql\nb: &b\n  pool: 5\nproduction:\n  <<: *a\n  <<: *b\n  database: x\n',
      ).postgres,
    ).toEqual({ urlEnv: 'DATABASE_URL' });
  });

  // Each is production's settings, on top of `adapter: postgresql`.
  it.each([
    ['nothing', '', 'DATABASE_URL'],
    [
      'a fixed host and user, password from a variable',
      '  host: db.example.com\n  username: app\n  password: <%= ENV["PW"] %>',
      'DATABASE_URL',
    ],
    [
      'host from credentials',
      '  host: <%= Rails.application.credentials.db_host %>',
      'DATABASE_URL',
    ],
    ['a fixed hostaddr', '  hostaddr: 10.0.0.5', undefined],
    ['a fixed url', '  url: postgres://u:p@db.example.com/live', undefined],
    ['an empty url', '  url:', undefined],
    ['url from credentials', '  url: <%= Rails.application.credentials.db_url %>', undefined],
    [
      'credentials before the variable',
      '  url: <%= Rails.application.credentials.db_url || ENV["DATABASE_URL"] %>',
      undefined,
    ],
    [
      'credentials after the variable',
      "  url: <%= ENV['DATABASE_URL'].presence || Rails.application.credentials.dig(:db, :url) %>",
      'DATABASE_URL',
    ],
    ['a fallback', '  url: <%= ENV.fetch("DB", "postgres://db.example.com/live") %>', 'DB'],
    ['a fallback block', '  url: <%= ENV.fetch("DB") { "postgres://x/live" } %>', 'DB'],
    ['a fallback after ||', "  url: \"<%= ENV['DB'] || 'postgres://x/live' %>\"", 'DB'],
    ['two variables', '  url: <%= ENV["A_URL"] || ENV["DATABASE_URL"] %>', 'A_URL'],
    ['a changed variable', '  url: <%= ENV["DB"].sub("a", "b") %>', undefined],
    ['a condition', '  url: <%= ENV["DB"] ? "postgres://x/live" : ENV["B"] %>', undefined],
    ['a condition after ||', '  url: <%= ENV["DB"] || ENV["B"] ? "a" : "b" %>', undefined],
    ['a variable in a fixed url', '  url: postgres://u:<%= ENV["PW"] %>@x/live', undefined],
    ['other Ruby', '  url: <%= Shop::Settings.database %>', undefined],
    ['a merge below the variable', '  url: <%= ENV["DB"] %>\n  <<: *live', undefined],
    ['a merge above the variable', '  <<: *live\n  url: <%= ENV["DB"] %>', 'DB'],
  ])('writes a seed only for a database that is surely its own: %s', async (_, lines, urlEnv) => {
    const yml = `live: &live\n  url: postgres://db.example.com/live\nproduction:\n  adapter: postgresql\n${lines}\n`;
    const text = { 'config/database.yml': yml };
    expect(app(text).foreignDatabase).toBe(urlEnv === undefined ? true : undefined);
    const setup = await guess(files(text));
    if (urlEnv === undefined) {
      expect(setup.config.app).not.toHaveProperty('seed');
      expect(setup.text).toContain('# no app.seed:');
      expect(notes(app(text))).toContain('app.start would use the real one too');
    } else {
      expect(setup.text).toMatch(/^ {2}seed: .*db:prepare/m);
      expect(setup.config.app.database).toMatchObject({ urlEnv });
    }
  });

  it.each([
    ['its own fixed url', '    url: postgres://db.example.com/cache'],
    ['another kind', '    adapter: mysql2'],
    ['a SQLite file elsewhere', '    adapter: sqlite3\n    database: /var/data/x.sqlite3'],
    ['a SQLite file above', '    adapter: sqlite3\n    database: ../x.sqlite3'],
  ])('writes no seed when one of several databases is not its own: %s', (_, lines) => {
    const base = 'production:\n  primary:\n    adapter: postgresql\n  cache:\n';
    const found = app({ 'config/database.yml': `${base}${lines}\n` });
    expect(found.foreignDatabase).toBe(true);
    expect(notes(found)).toContain('"cache"');
  });

  it.each([
    ['production: postgres://db.example.com/live\n', true],
    ['production: <%= ENV["DATABASE_URL"] %>\n', undefined],
    ['production:\n  database: x\nshared:\n  url: postgres://db.example.com/live\n', true],
    ['<% if live? %>\nproduction:\n  adapter: postgresql\n<% end %>\n', true],
    ['<%= File.read("x.yml") %>\n', true],
    ['production:\n  adapter: mysql2\n', undefined],
    ['production:\n  adapter: mysql2\n  url: mysql2://db.example.com/live\n', true],
    ['production:\n  adapter: mysql2\n  socket: /tmp/mysql.sock\n', undefined],
    ['production:\n  adapter: trilogy\n  socket: /tmp/mysql.sock\n', true],
    ['production:\n  adapter: oracle_enhanced\n', true],
    ['production:\n  adapter: sqlite3\n  database: storage/<%= Rails.env %>.sqlite3\n', undefined],
    ['production:\n  adapter: sqlite3\n  database: <%= ENV["FILE"] %>\n', true],
    ['production:\n  adapter: sqlite3\n  url: sqlite3:/data/live\n', true],
    ['development:\n  adapter: postgresql\n', undefined],
    ['development:\n  adapter: sqlite3\n', true],
    [undefined, undefined],
  ])('knows whose database this is: %j', (yml, foreign) => {
    expect(app({ 'config/database.yml': yml }).foreignDatabase).toBe(foreign);
  });

  it('writes no seed when Ruby code connects in its own way', () => {
    const foreign = (path: string, ruby: string): unknown => app({ [path]: ruby }).foreignDatabase;
    const model = 'app/models/legacy.rb';
    expect(foreign(model, 'establish_connection "postgres://db.example.com/live"')).toBe(true);
    expect(foreign(model, 'establish_connection(ENV["LEGACY_URL"])')).toBe(true);
    expect(foreign(model, 'establish_connection(ENV["DATABASE_URL"])')).toBeUndefined();
    expect(foreign(model, 'establish_connection :legacy')).toBeUndefined();
    expect(foreign(model, '# establish_connection "postgres://x/live"')).toBeUndefined();
    const puma = 'on_worker_boot do\n  ActiveRecord::Base.establish_connection\nend\n';
    expect(foreign('config/puma.rb', puma)).toBeUndefined();
    const url = 'config/initializers/url.rb';
    expect(foreign(url, 'ENV["DATABASE_URL"] = "postgres://x/live"')).toBe(true);
    expect(foreign(url, 'ENV["DATABASE_URL"] ||= "postgres://x/live"')).toBeUndefined();
    expect(foreign('config/boot.rb', 'Dotenv.overload(".env.production")')).toBe(true);
    const own = `${APP['config/application.rb']}def config.database_configuration = Settings.db\n`;
    expect(foreign('config/application.rb', own)).toBe(true);
  });

  it('copies the example of config/database.yml before the gems, which may depend on it', () => {
    const found = app({
      'config/database.yml': undefined,
      'config/database.yml.sample': POSTGRES,
    });
    expect(found.build).toMatch(
      /^\(\[ -f config\/database\.yml \] \|\| cp config\/database\.yml\.sample config\/database\.yml\) && bundle config /,
    );
    expect(found.postgres).toEqual({ urlEnv: 'DATABASE_URL' });
  });

  it('says what SQLite and MySQL mean, and when no file names the database', () => {
    const of = (adapter: string): Detection =>
      app({ 'config/database.yml': `production:\n  adapter: ${adapter}\n  database: x\n` });
    expect(of('sqlite3')).not.toHaveProperty('postgres');
    expect(of('sqlite3').migrate).toBe(
      `env -u DATABASE_URL -u PRIMARY_DATABASE_URL ${PRODUCTION} bin/rails db:prepare`,
    );
    expect(of('sqlite3').sqlite).toEqual(['x']);
    // Rails picks the adapter by the first word of the address.
    for (const adapter of ['mysql2', 'trilogy']) {
      expect(of(adapter).mysql).toEqual({ urlEnv: 'DATABASE_URL', image: 'mysql' });
      expect(of(adapter).migrate).toBe(
        `DATABASE_URL="${adapter}\${DATABASE_URL#mysql}" ${PRODUCTION} bin/rails db:prepare`,
      );
    }
    expect(notes(of('oracle_enhanced'))).toContain('neither Postgres, MySQL nor SQLite');
    const unknown = app({
      'config/database.yml': '<%= ERB.new(File.read(path)).result %>\n',
      'Gemfile.lock': lock('rails 8.1.4.1', 'puma', 'sqlite3', 'mysql2'),
    });
    expect(unknown).not.toHaveProperty('postgres');
    expect(notes(unknown)).toContain("couldn't tell which database");
    expect(notes(unknown)).not.toMatch(/the app uses (SQLite|MySQL)/);
  });

  it('gives each of several MySQL databases its own address (§13 M39)', () => {
    const { start, foreignDatabase } = app({
      'config/database.yml':
        'default: &default\n  adapter: mysql2\nproduction:\n  primary:\n    <<: *default\n  cache:\n    <<: *default\n',
    });
    expect(foreignDatabase).toBeUndefined();
    // What the shell makes of it, whichever shell runs it.
    for (const shell of ['sh', 'bash']) {
      const prefix = (start ?? '').split(' RAILS_ENV=')[0] ?? '';
      const out = execFileSync(shell, ['-c', `${prefix} env`], {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'], DATABASE_URL: 'mysql://root:app@127.0.0.1:1/app' },
      });
      expect(out).toContain('\nDATABASE_URL=mysql2://root:app@127.0.0.1:1/app\n'.trimStart());
      expect(out).toContain('CACHE_DATABASE_URL=mysql2://root:app@127.0.0.1:1/app_cache\n');
    }
  });

  it("names every SQLite file of production's settings (§13 M39)", async () => {
    const yml = `default: &default
  adapter: sqlite3
production:
  primary:
    <<: *default
    database: storage/production.sqlite3
  cache:
    <<: *default
    database: storage/production_cache.sqlite3
  old:
    <<: *default
    database: storage/old.sqlite3
    database_tasks: false
`;
    const sqlite = ['storage/production.sqlite3', 'storage/production_cache.sqlite3'];
    expect(app({ 'config/database.yml': yml }).sqlite).toEqual(sqlite);
    const setup = await guess(files({ 'config/database.yml': yml }));
    expect(setup.config.app).toMatchObject({ sqlite });
    expect(setup.config.app).not.toHaveProperty('database');
  });

  it('says what the tables need: psql, and extensions the image does not have', () => {
    const sql = app({
      'db/schema.rb': undefined,
      'db/structure.sql': 'CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;\n',
    });
    expect(notes(sql)).toContain('db/structure.sql');
    expect(notes(sql)).toContain('pgvector/pgvector');
    const schema = app({
      'db/schema.rb': 'enable_extension "pg_catalog.plpgsql"\nenable_extension "postgis"\n',
    });
    expect(notes(schema)).toContain('postgis/postgis');
    expect(notes(schema)).not.toContain('structure.sql');
  });

  it('asks for the master key only when the settings use the credentials', () => {
    const enc = { 'config/credentials.yml.enc': 'x' };
    expect(notes(app(enc))).not.toContain('RAILS_MASTER_KEY');
    const settings = (text: string): string =>
      notes(app({ ...enc, 'config/environments/production.rb': text }));
    expect(settings('# config.require_master_key = true')).not.toContain('RAILS_MASTER_KEY');
    expect(settings('config.require_master_key = true')).toContain('settings need its credentials');
    expect(settings('Rails.application.credentials.dig(:smtp, :user)')).toContain('settings read');
    expect(settings('x = Rails.application.credentials.secret_key_base')).not.toContain('MASTER');
    const storage = 'amazon:\n  # key: <%= Rails.application.credentials.dig(:aws) %>\n';
    expect(notes(app({ ...enc, 'config/storage.yml': storage }))).not.toContain('MASTER');
  });

  it('finds a page that works before the tables are there', () => {
    const health = (routes: string, more: Record<string, string> = {}): string | undefined =>
      app({ 'config/routes.rb': `draw do\n${routes}\nend\n`, ...more }).health;
    expect(health('  get "alive", to: "rails/health#show"')).toBe('/alive');
    expect(health('  # get "up" => "rails/health#show"')).toBeUndefined();
    expect(health('  scope "/:locale" do\n    get "up" => "rails/health#show"\n  end')).toBe(
      undefined,
    );
    expect(health('  namespace :admin do\n  end\n  get "up" => "rails/health#show"')).toBe('/up');
    expect(health('  constraints host: "x" do\n    get "up" => "rails/health#show"\n  end')).toBe(
      '/up',
    );
    const route = "  get '/health', to: 'health#show'";
    const file = { 'public/robots.txt': '' };
    const controller = (text: string): Record<string, string> => ({
      ...file,
      'app/controllers/health_controller.rb': text,
    });
    // One without models is used; one that may ask the database gives way to a file.
    expect(health(route, controller('class H < ActionController::Base\n render plain: "OK"'))).toBe(
      '/health',
    );
    expect(health(route, controller('class H < ApplicationController\n head :ok'))).toBe(
      '/robots.txt',
    );
    expect(health(route, controller('class H < ActionController::API\n User.count'))).toBe(
      '/robots.txt',
    );
    expect(health('  get "/healthz", to: proc { [200, {}, ["ok"]] }', file)).toBe('/healthz');
    expect(health(route)).toBe('/health');
    expect(health('', { 'public/404.html': '' })).toBe('/404.html');
    expect(notes(app({ 'config/routes.rb': '' }))).toContain('rails/health#show');
  });

  it("counts queries from the app's spans only with the guide's tracing.rb", async () => {
    const tracing = { 'config/initializers/tracing.rb': '"code.stacktrace" => lines' };
    const setup = await guess(files(tracing));
    expect(setup.config.app.database).toMatchObject({ queries: false });
    expect(notes(app())).toContain("copy the guide's tracing.rb");
    const gems = { 'Gemfile.lock': lock(...RAILS, 'opentelemetry-sdk') };
    expect(notes(app(gems))).toContain("OpenTelemetry's gems don't say");
    expect(app(gems).start).not.toContain('OTEL_TRACES_EXPORTER');
    // Both would send each query twice.
    expect(app({ ...gems, ...tracing }).start).toMatch(/^OTEL_TRACES_EXPORTER=none RAILS_ENV=/);
  });

  it('never takes a Compose file for development as the app', () => {
    const compose = (service: string, more: Record<string, string> = {}): number =>
      app({
        'docker-compose.yml': `services:\n  web:\n    build: .\n    ports: ["3000:3000"]\n${service}  db:\n    image: postgres:17\n`,
        ...more,
      }).compose.length;
    expect(compose('    command: bin/rails s -b 0.0.0.0\n')).toBe(0);
    expect(compose('    environment:\n      RAILS_ENV: development\n')).toBe(0);
    expect(compose('    environment:\n      RAILS_ENV: ${RAILS_ENV:-development}\n')).toBe(0);
    expect(compose('    environment:\n      RAILS_ENV: production\n')).toBe(1);
    expect(compose('    environment:\n      - RAILS_ENV=production\n')).toBe(1);
    const image = 'FROM ruby:4.0\nENV BUNDLE_PATH="/x" \\\n    RAILS_ENV="production"\n';
    expect(compose('', { Dockerfile: image })).toBe(1);
    const inside = app({
      'docker-compose.yml':
        'services:\n  web:\n    build: .\n    ports: ["80:80"]\n    environment: { RAILS_ENV: production }\n  db:\n    image: pgvector/pgvector:pg17\n',
    });
    expect(inside.compose[0]?.postgres).toEqual(['db']);
    expect(inside.migrate).toBe('bin/rails db:prepare');
  });

  it('says what else the app needs', () => {
    const redis = app({
      'Gemfile.lock': lock(...RAILS, 'sidekiq'),
      'config/environments/production.rb': 'config.cache_store = :redis_cache_store',
      'config/cable.yml':
        'development:\n  adapter: async\nproduction:\n  adapter: redis\n  url: <%= ENV.fetch("REDIS_URL") { "x" } %>\n',
    });
    expect(notes(redis)).toContain('uses Redis (its cache, Sidekiq, Action Cable)');
    const cable = 'development:\n  adapter: redis\nproduction:\n  adapter: solid_cable\n';
    expect(notes(app({ 'config/cable.yml': cable }))).not.toContain('Redis');
    expect(notes(app({ '.ruby-version': 'jruby-10.0.8.0\n' }))).toContain('runs on jruby');
    expect(notes(app({ '.ruby-version': 'ruby-3.4.13\n' }))).not.toContain('runs on');
    expect(notes(app({ 'Gemfile.lock': lock('rails 8.1.4.1', 'pg') }))).toContain('no puma');
    const vips = { 'Gemfile.lock': lock(...RAILS, 'ruby-vips') };
    expect(notes(app(vips))).not.toContain('libvips');
    const view = { 'app/views/a/show.html.erb': '<%= image_tag a.photo.variant(:small) %>' };
    expect(notes(app({ ...vips, ...view }))).toContain('libvips');
    const paid =
      'source "https://rubygems.org"\nsource "https://gems.contrib-sys.com" do\n  gem "x"\nend\n';
    expect(notes(app({ Gemfile: paid }))).toContain('BUNDLE_GEMS__CONTRIB___SYS__COM');
  });

  it('keeps the development gems when the seeds use them, and says when the rows are random', () => {
    const seeds = (text: string): Detection => app({ 'db/seeds.rb': text });
    expect(seeds('User.create!(name: "a")').build).toContain('without');
    expect(notes(seeds('User.create!(name: "a")'))).not.toContain('random');
    const faker = seeds('User.create!(name: Faker::Name.name)');
    expect(faker.build).not.toContain('without');
    expect(notes(faker)).toContain('Faker::Config.random');
    expect(notes(seeds('srand(1)\nx = rand(3)'))).not.toContain('random');
  });

  it("names an example file's empty variables, without those pairrun sets", () => {
    const text = 'SECRET_KEY_BASE=\nRAILS_ENV=\nSTRIPE_KEY=\nMAIL=a@b.c\n# OTHER=\nDATABASE_URL=\n';
    expect(app({ '.env.example': text }).envExample).toEqual(['STRIPE_KEY']);
  });

  it('knows which of its servers are for development', () => {
    for (const command of [
      'bin/rails server -p $PORT',
      'bundle exec rails s -b 127.0.0.1',
      'rails s -e development',
      'RAILS_ENV=development bin/rails s',
      'bin/dev',
    ]) {
      expect(isDevServer(command), command).toBe(true);
    }
    for (const command of [
      'RAILS_ENV=production bin/rails server -p $PORT',
      'bundle exec rails server -e production',
      'bin/rails s --environment=staging',
      'bundle exec puma -e production',
      'node bin/dev-less.js',
    ]) {
      expect(isDevServer(command), command).toBe(false);
    }
  });
});
