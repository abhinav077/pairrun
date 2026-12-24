import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { type Detection, detectProject, isDevServer } from './detect.js';
import { guessSetup } from './guess.js';
import { allowsPhp } from './laravel.js';

const ROOT = join(import.meta.dirname, '../../../..');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-laravel-'));
  dirs.push(dir);
  for (const [path, text] of Object.entries({ '.git/HEAD': '', ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const composer = (extra: object = {}, require: object = {}): string =>
  JSON.stringify({ require: { php: '^8.3', 'laravel/framework': '^13.17', ...require }, ...extra });
const APP = {
  artisan: '#!/usr/bin/env php\n',
  'composer.json': composer(),
  'composer.lock': JSON.stringify({ packages: [] }),
  '.env.example': 'APP_KEY=\nDB_CONNECTION=pgsql\n',
  'bootstrap/app.php':
    "<?php return Application::configure()->withRouting(web: 'x', health: '/up')->create();",
};
/** Files of `APP`, with some changed, added, or (undefined) taken away. */
function app(changes: Record<string, string | undefined> = {}): Detection {
  const files: [string, string | undefined][] = Object.entries({ ...APP, ...changes });
  return detectProject(
    folder(Object.fromEntries(files.filter((e): e is [string, string] => e[1] !== undefined))),
  );
}
const notes = (detection: Detection): string => detection.notes.join('\n');

describe('Laravel (§13 M33)', () => {
  it('reads the example', () => {
    const found = detectProject(join(ROOT, 'examples/laravel-recipes'));
    expect(found).toMatchObject({
      framework: 'Laravel',
      build: `composer install --no-interaction --no-progress && ([ -f .env ] || cp .env.example .env) && (grep -qE '^APP_KEY="?[^"[:space:]]' .env || (echo; echo APP_KEY=pairrun-test-key-only-not-secret) >> .env)`,
      start:
        'cd public && APP_ENV=production APP_DEBUG=false XDEBUG_MODE=off PHP_CLI_SERVER_WORKERS=8 php -S 127.0.0.1:$PORT ../vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php',
      migrate: 'php artisan migrate --force',
      seed: 'php artisan db:seed --force',
      health: '/up',
      postgres: { urlEnv: 'DB_URL', fromSpans: true },
      envExample: [],
    });
    expect(isDevServer(found.start ?? '')).toBe(false);
    expect(found.notes).toEqual([expect.stringContaining("PHP's own small server")]);
  });

  it("counts queries from the app's spans only when the app loads the guide's provider", async () => {
    const provider = {
      'app/Providers/TracingServiceProvider.php': "<?php ['code.stacktrace' => 1];",
    };
    const load = '<?php return [TracingServiceProvider::class];';
    const loaded = { ...APP, ...provider, 'bootstrap/providers.php': load };
    const setup = await guessSetup({
      dir: folder(loaded),
      configPath: 'pairrun.yml',
      baseFiles: Object.keys(loaded),
      prFiles: Object.keys(loaded),
    });
    expect(setup.config.app.database).toMatchObject({ queries: false });
    const unused = app({
      ...provider,
      'bootstrap/providers.php': `<?php return [\n// ${load}\n];`,
    });
    expect(unused.postgres).toEqual({ urlEnv: 'DB_URL' });
    expect(notes(unused)).toContain("isn't in bootstrap/providers.php");
    expect(notes(app({ ...provider, 'config/app.php': '' }))).toContain(
      "isn't in config/app.php's",
    );
    expect(notes(app())).toContain("copy the guide's TracingServiceProvider.php");
  });

  it('works out a whole setup with nobody to ask', async () => {
    const dir = folder(APP);
    const setup = await guessSetup({
      dir,
      configPath: 'pairrun.yml',
      baseFiles: Object.keys(APP),
      prFiles: Object.keys(APP),
    });
    expect(setup).toMatchObject({ framework: 'Laravel', pages: ['/'], envExample: [] });
    expect(setup.config.app).toMatchObject({
      mode: 'commands',
      ready: '/up',
      services: 'docker-compose.pairrun-db.yml',
      seed: 'php artisan migrate --force',
      database: { service: 'db', urlEnv: 'DB_URL' },
    });
    expect(setup.files.map((file) => file.path)).toEqual(['docker-compose.pairrun-db.yml']);
  });

  it('reads a Postgres connection that is made in a variable (M37, Coolify)', () => {
    const config = (after: string): Record<string, string> => ({
      'config/database.php': `<?php
$pgsql = ['driver' => 'pgsql', 'url' => env('DATABASE_URL'), 'host' => env('DB_HOST', 'db')];
${after}
return ['default' => env('DB_CONNECTION', 'pgsql'), 'connections' => ['pgsql' => $pgsql]];`,
    });
    const plain = app(config(''));
    expect(plain.postgres).toEqual({ urlEnv: 'DATABASE_URL' });
    expect(plain.foreignDatabase).toBeUndefined();
    // Reads and writes can go elsewhere after this: no seed, and the reason.
    const split = app(config("if (env('DB_READ_HOST')) { $pgsql['read'] = ['host' => 'other']; }"));
    expect(split.postgres).toEqual({ urlEnv: 'DATABASE_URL' });
    expect(split.foreignDatabase).toBe(true);
    expect(notes(split)).toContain('uses the Postgres connection ($pgsql) again');
    expect(notes(split)).not.toContain('reads no address');
  });

  it('uses an environment without a file of its own in the repository', () => {
    const start = (files: Record<string, string>): string => app(files).start ?? '';
    expect(start({})).toContain(' APP_ENV=production ');
    expect(start({ '.env.production': 'APP_KEY=\n' })).toContain(' APP_ENV=staging ');
    expect(start({ '.env.production': '', '.env.staging': '' })).toContain(' APP_ENV=pairrun ');
    expect(notes(app({ '.env.production': '' }))).toContain('has a .env.production');
    expect(notes(app())).not.toContain('.env.production');
  });

  it("writes no command that changes a database when it may not be pairrun's", async () => {
    const setup = async (changes: Record<string, string>): Promise<string> =>
      (
        await guessSetup({
          dir: folder({ ...APP, ...changes }),
          configPath: 'pairrun.yml',
          baseFiles: [],
          prFiles: [],
        })
      ).text;
    const connections = (postgres: string): string =>
      `<?php return ['default' => 'pgsql', 'connections' => ['pgsql' => ['driver' => 'pgsql', ${postgres}]]];`;
    const mine = { 'config/database.php': connections("'url' => env('DB_URL'), 'host' => 'db'") };
    const fixed = { 'config/database.php': connections("'host' => 'db.example.com'") };
    expect(await setup(mine)).toMatch(/^ {2}seed: php artisan migrate --force/m);
    expect(await setup({ '.env.example': 'DB_CONNECTION=sqlite\n' })).toMatch(/^ {2}seed: /m);
    for (const changes of [fixed, { '.env.example': 'DB_CONNECTION=sqlsrv\nDB_HOST=db\n' }]) {
      const text = await setup(changes);
      expect(text).not.toMatch(/^ {2}seed: /m);
      expect(text).toContain("# no app.seed: pairrun can't be sure");
      expect(text).toContain('set it to: php artisan migrate --force');
    }
  });

  it('is only Laravel with artisan and laravel/framework', () => {
    expect(app({ artisan: undefined })).not.toHaveProperty('framework');
    const lumen = JSON.stringify({ require: { 'laravel/lumen-framework': '^10' } });
    expect(app({ 'composer.json': lumen })).not.toHaveProperty('framework');
    expect(app({ 'composer.json': '{ not json' })).not.toHaveProperty('framework');
  });

  it('says when there is no composer.lock, and works without .env.example', () => {
    expect(notes(app())).not.toContain('composer.lock');
    const bare = app({ 'composer.lock': undefined, '.env.example': undefined });
    expect(notes(bare)).toContain('there is no composer.lock');
    expect(bare.build).toContain(' && touch .env && ');
    expect(bare.build).toMatch(/ APP_KEY=[\w-]{32}\) >> \.env\)$/);
  });

  it('installs development packages only when there is a seeder', () => {
    expect(app().build).toContain('composer install --no-interaction --no-progress --no-dev &&');
    const seeder = 'public function run() { User::factory(10)->create(); }';
    const seeded = app({ 'database/seeders/DatabaseSeeder.php': seeder });
    expect(seeded.build).not.toContain('--no-dev');
    expect(seeded.seed).toBe('php artisan db:seed --force');
    expect(notes(seeded)).toContain('fake()->seed(1);');
    const fixed = seeder.replace('User', 'fake()->seed(1); User');
    expect(notes(app({ 'database/seeders/DatabaseSeeder.php': fixed }))).not.toContain('random');
  });

  it("builds a package.json's assets, and never takes it for the app", () => {
    const vite = JSON.stringify({
      scripts: { build: 'vite build', dev: 'vite' },
      devDependencies: { vite: '^8', 'laravel-vite-plugin': '^3' },
    });
    const skeleton = app({ 'package.json': vite });
    expect(skeleton.framework).toBe('Laravel');
    expect(skeleton).not.toHaveProperty('packageManager');
    expect(skeleton.build).toMatch(/ && npm install && npm run build$/);
    expect(app({ 'package.json': vite, 'package-lock.json': '{}' }).build).toMatch(
      / && npm ci && npm run build$/,
    );
    expect(app({ 'package.json': vite, 'yarn.lock': '' }).build).toMatch(
      / && yarn install --frozen-lockfile && yarn build$/,
    );
    // A lock file above the app may belong to other packages, where `npm ci` would stop.
    const repo = folder({
      'package-lock.json': '{}',
      ...Object.fromEntries(
        Object.entries({ ...APP, 'package.json': vite }).map(([path, text]) => [
          `back/${path}`,
          text,
        ]),
      ),
    });
    expect(detectProject(join(repo, 'back')).build).toMatch(/ && npm install && npm run build$/);
    const mix = JSON.stringify({ scripts: { production: 'mix --production' } });
    expect(app({ 'package.json': mix }).build).toMatch(/ && npm install && npm run production$/);
    expect(app({ 'package.json': '{}' }).build).not.toContain('npm');
  });

  it("finds the database's address: DB_URL, the older DATABASE_URL, or none", () => {
    const config = (url: string): string =>
      `<?php return [
        'default' => env('DB_CONNECTION', 'pgsql'),
        'connections' => [
          'mysql' => ['driver' => 'mysql', 'url' => env('MYSQL_URL'), 'options' => [1 => [2]]],
          'pgsql' => ['driver' => 'pgsql', ${url} 'host' => env('DB_HOST')],
        ],
      ];`;
    const file = 'config/database.php';
    const older = app({
      '.env.example': 'APP_KEY=\n',
      [file]: config("'url' => env('DATABASE_URL'),"),
    });
    expect(older.postgres).toEqual({ urlEnv: 'DATABASE_URL' });
    const none = app({ [file]: config('') });
    expect(none.postgres).toEqual({ urlEnv: 'DB_URL' });
    expect(notes(none)).toContain("Add 'url' => env('DB_URL')");
    const commented = app({ [file]: config("// 'url' => env('OLD_URL'),\n") });
    expect(commented.postgres).toEqual({ urlEnv: 'DB_URL' });
    const own = config("'url' => env('MAIN_URL'),")
      .replaceAll('pgsql', 'main')
      .replace("'driver' => 'main'", "'driver' => 'pgsql'");
    expect(app({ '.env.example': 'DB_CONNECTION="main" # ours\n', [file]: own }).postgres).toEqual({
      urlEnv: 'MAIN_URL',
    });
  });

  it('says what SQLite and MySQL mean for the runs', () => {
    const sqlite = app({ '.env.example': 'APP_KEY=\nDB_CONNECTION=sqlite\n# DB_HOST=x\n' });
    expect(sqlite).not.toHaveProperty('postgres');
    expect(sqlite.migrate).toBe('php artisan migrate --force');
    expect(sqlite.sqlite).toEqual(['database/database.sqlite']);
    expect(sqlite.unset).toEqual(['DB_URL', 'DB_DATABASE']);
    expect(sqlite.build).toContain(' && touch database/database.sqlite');
    const mysql = app({ '.env.example': 'DB_CONNECTION=mysql\n' });
    expect(mysql).not.toHaveProperty('postgres');
    expect(mysql.mysql).toEqual({ urlEnv: 'DB_URL', image: 'mysql' });
    expect(mysql.foreignDatabase).toBeUndefined();
    // A socket wins over the address, so the shell's is kept away.
    expect(mysql.unset).toEqual(['DB_SOCKET']);
    expect(notes(mysql)).not.toContain('counts Postgres queries');
  });

  it('writes a MySQL server of its own, and one of MariaDB (§13 M39)', async () => {
    const setup = (changes: Record<string, string>) => {
      const files = { ...APP, ...changes };
      return guessSetup({
        dir: folder(files),
        configPath: 'pairrun.yml',
        baseFiles: Object.keys(files),
        prFiles: Object.keys(files),
      });
    };
    const mysql = await setup({ '.env.example': 'DB_CONNECTION=mysql\n' });
    expect(mysql.text).toContain('  services: docker-compose.pairrun-db.yml');
    expect(mysql.config.app).toMatchObject({
      seed: 'php artisan migrate --force',
      database: { service: 'db', urlEnv: 'DB_URL' },
    });
    expect(mysql.files[0]?.text).toContain('image: mysql:8.4\n');
    // Laravel picks the driver by the first word of the address.
    const maria = await setup({ '.env.example': 'DB_CONNECTION=mariadb\n' });
    expect(maria.files[0]?.text).toContain('image: mariadb:11.4\n');
    expect(maria.config.app.seed).toBe(
      'DB_URL="mariadb${DB_URL#mysql}" php artisan migrate --force',
    );
    const service = (more: string): string =>
      `services:\n  mysql:\n    image: mysql:8.0\n    environment:\n      MYSQL_DATABASE: shop\n${more}`;
    const own = await setup({
      '.env.example': 'DB_CONNECTION=sqlite\n',
      'docker-compose.yml': service('      MYSQL_ROOT_PASSWORD: ${DB_PASSWORD:-secret}\n'),
    });
    expect(own.config.app).toMatchObject({
      services: 'docker-compose.yml',
      seed: 'DB_CONNECTION=mysql php artisan migrate --force',
    });
    // Without a root password that is always there, pairrun can't use that service.
    for (const more of ['      MYSQL_ROOT_PASSWORD: ${DB_PASSWORD}\n', '      MYSQL_USER: me\n']) {
      const without = await setup({
        '.env.example': 'DB_CONNECTION=mysql\n',
        'docker-compose.yml': service(more),
      });
      expect(without.config.app).toMatchObject({ services: 'docker-compose.pairrun-db.yml' });
    }
    const sqlite = await setup({ '.env.example': 'DB_CONNECTION=sqlite\n' });
    expect(sqlite.config.app).toMatchObject({ sqlite: ['database/database.sqlite'] });
    expect(sqlite.config.app).not.toHaveProperty('services');
  });

  it('writes no seed when something wins over the address (§13 M39)', () => {
    const settings = (kind: string, more: string): Record<string, string> => ({
      '.env.example': `DB_CONNECTION=${kind}\n`,
      'config/database.php': `<?php return ['connections' => ['${kind}' => ['driver' => '${kind}', 'url' => env('DB_URL'),\n${more}\n]]];`,
    });
    const foreign = (files: Record<string, string>): unknown => app(files).foreignDatabase;
    expect(foreign(settings('mysql', "'unix_socket' => env('DB_SOCKET', ''),"))).toBeUndefined();
    expect(foreign(settings('mysql', "'unix_socket' => '/run/live.sock',"))).toBe(true);
    expect(foreign(settings('mysql', "'unix_socket' => env('DB_SOCKET', '/run/x.sock'),"))).toBe(
      true,
    );
    expect(foreign({ '.env.example': 'DB_CONNECTION=mysql\nDB_SOCKET=/run/x.sock\n' })).toBe(true);
    for (const kind of ['mysql', 'pgsql']) {
      const split = app(settings(kind, "'read' => ['host' => ['10.0.0.1']],"));
      expect(split.foreignDatabase, kind).toBe(true);
      expect(notes(split)).toContain('wins over the address');
    }
    // SQLite: a file elsewhere is not the app's own, and one that isn't certain is not written.
    const file = (line: string): Detection =>
      app({ '.env.example': `DB_CONNECTION=sqlite\nDB_DATABASE=${line}\n` });
    expect(file('/home/me/live.sqlite').foreignDatabase).toBe(true);
    expect(file('/home/me/live.sqlite')).not.toHaveProperty('sqlite');
    expect(file('app.sqlite')).not.toHaveProperty('sqlite');
    expect(notes(file('app.sqlite'))).toContain('app.sqlite');
    expect(app(settings('sqlite', "'database' => database_path('shop.sqlite'),")).sqlite).toEqual([
      'database/shop.sqlite',
    ]);
  });

  it('reads settings in app/Config, and says when no file names the database', () => {
    const host = 'APP_KEY=\nDB_HOST=localhost\n';
    const bookstack = app({
      '.env.example': host,
      'app/Config/database.php': "<?php return ['default' => env('DB_CONNECTION', 'mysql')];",
    });
    expect(bookstack).not.toHaveProperty('postgres');
    expect(bookstack.mysql).toEqual({ urlEnv: 'DB_URL', image: 'mysql' });
    expect(bookstack.foreignDatabase).toBe(true);
    expect(notes(bookstack)).toContain('the MySQL connection in config/database.php reads no');
    for (const example of [host, 'APP_KEY=\n', undefined]) {
      const unknown = app({ '.env.example': example });
      expect(unknown).not.toHaveProperty('postgres');
      expect(notes(unknown)).toContain("couldn't tell which database");
      expect(notes(unknown)).not.toContain('the app uses SQLite');
    }
    const postgres = app({
      '.env.example': host,
      'docker-compose.yml': 'services:\n  db:\n    image: postgres:17\n',
    });
    expect(postgres.postgres).toEqual({ urlEnv: 'DB_URL' });
    expect(postgres.start).toContain('DB_CONNECTION=pgsql');
  });

  it('says when the app also needs Redis', () => {
    const redis = app({ '.env.example': 'SESSION_DRIVER=redis\nCACHE_STORE=redis\n' });
    expect(notes(redis)).toContain('SESSION_DRIVER, CACHE_STORE in .env.example say redis');
    expect(notes(app())).not.toContain('Redis');
  });

  it("takes Sail's Postgres as the app's, and never starts Sail or PHP-FPM as the app", async () => {
    const sail = {
      '.env.example':
        'APP_KEY=\nDB_CONNECTION=sqlite\nSTRIPE_SECRET=\nAWS_BUCKET=\nMAIL_HOST=null\nAPP_URL="http://x" # y\n',
      'compose.yaml': `services:
  laravel.test:
    build: { context: ./vendor/laravel/sail/runtimes/8.5 }
    image: sail-8.5/app
    ports: ['\${APP_PORT:-80}:80']
  pgsql:
    image: postgres:18-alpine
`,
    };
    const found = app(sail);
    expect(found.compose).toEqual([]);
    expect(found.start).toMatch(/^cd public && DB_CONNECTION=pgsql APP_ENV=production /);
    expect(found.migrate).toBe('DB_CONNECTION=pgsql php artisan migrate --force');
    expect(notes(found)).toContain('sets DB_CONNECTION=pgsql');
    expect(found.envExample).toEqual(['STRIPE_SECRET']);
    const files = { ...APP, ...sail };
    const setup = await guessSetup({
      dir: folder(files),
      configPath: 'pairrun.yml',
      baseFiles: Object.keys(files),
      prFiles: Object.keys(files),
    });
    expect(setup.config.app).toMatchObject({
      mode: 'commands',
      services: 'docker-compose.pairrun-db.yml',
    });

    const fpm =
      'services:\n  app:\n    build: .\n    expose: [9000]\n  web:\n    image: nginx\n  db:\n    image: postgres:17\n';
    expect(app({ 'docker-compose.yml': fpm }).compose).toEqual([]);
    const whole = 'services:\n  app:\n    build: .\n    ports: ["8000:8000"]\n';
    expect(app({ 'docker-compose.yml': whole }).compose).toHaveLength(1);
    // Compose runs the app, so nothing about app.start or GitHub's PHP.
    const both = app({
      'docker-compose.yml': `${whole}  db:\n    image: postgres:17\n`,
      'composer.json': composer({}, { 'ext-swoole': '*' }),
    });
    expect(notes(both)).not.toMatch(/app\.start|swoole/);
  });

  it('finds a health route, but not one behind a prefix it would have to guess', () => {
    const health = (files: Record<string, string>): string | undefined =>
      app({
        'bootstrap/app.php': "<?php // health: '/up',\n",
        '.env.example': 'SESSION_DRIVER=file\n',
        ...files,
      }).health;
    expect(app({ 'bootstrap/app.php': "->withRouting(health: 'status')" }).health).toBe('/status');
    const web = (text: string): string | undefined => health({ 'routes/web.php': text });
    expect(web("Route::get('health', HealthController::class);")).toBe('/health');
    expect(web("Route::get('/healthz', fn () => 'ok')->name('health');")).toBe('/healthz');
    expect(web("Route::middleware('throttle')->get('/healthz', fn () => 'ok');")).toBe('/healthz');
    expect(web("// Route::get('/health', 'x');")).toBeUndefined();
    expect(web("Http::get('/health');")).toBeUndefined();
    const inside = "{ if (true) { Route::get('/x', 'y'); } Route::get('/health', 'x'); }";
    expect(web(`Route::prefix('admin')->group(function () ${inside});`)).toBeUndefined();
    expect(
      web(
        `Route::middleware(['auth'])->prefix('/admin')->name('a.')->group(function () ${inside});`,
      ),
    ).toBeUndefined();
    expect(web(`Route::group(['prefix' => 'admin'], function () ${inside});`)).toBeUndefined();
    expect(web(`Route::middleware('web')->group(function () ${inside});`)).toBe('/health');
    expect(web(`Route::prefix('a')->group(function () { });\nRoute::get('/health', 'x');`)).toBe(
      '/health',
    );
    expect(health({ 'routes/api.php': "Route::get('/health', 'x');" })).toBe('/api/health');
    // A page with a session needs the tables, which aren't there until the app is ready.
    const page = { 'routes/web.php': "Route::get('/health', 'x');", 'public/robots.txt': '' };
    const older = { 'config/session.php': "'driver' => env('SESSION_DRIVER', 'file')," };
    expect(health({ ...page, '.env.example': 'SESSION_DRIVER=database\n' })).toBe('/robots.txt');
    expect(health({ ...page, '.env.example': '' })).toBe('/robots.txt');
    expect(health({ ...page, ...older, '.env.example': '' })).toBe('/health');
    // No route: a file the server sends by itself, since the tables aren't there yet.
    expect(health({ 'public/robots.txt': '' })).toBe('/robots.txt');
  });

  it('says when the app needs a PHP or an extension GitHub does not have', () => {
    expect(notes(app())).not.toContain('PHP ^');
    const locked = (php: string): string =>
      JSON.stringify({ packages: [{ name: 'acme/old', require: { php } }] });
    const older = notes(app({ 'composer.lock': locked('>=8.1 <8.5') }));
    expect(older).toContain('acme/old asks for PHP >=8.1 <8.5');
    expect(older).toContain('runs-on: ubuntu-24.04');
    expect(notes(app({ 'composer.lock': locked('^7.4') }))).toContain('app.compose');
    const swoole = composer({}, { 'ext-swoole': '*', 'laravel/octane': '^2' });
    expect(notes(app({ 'composer.json': swoole }))).toContain("machines don't have swoole");
    expect(notes(app({ 'composer.json': swoole }))).toContain('octane:start');
    const paid = composer({
      repositories: [{ type: 'composer', url: 'https://nova.laravel.com' }],
    });
    expect(notes(app({ 'composer.json': paid }))).toContain('nova.laravel.com');
  });

  it("doesn't run as production when that forces HTTPS links", () => {
    const provider = "if ($this->app->isProduction()) { URL::forceScheme('https'); }";
    const found = app({ 'app/Providers/AppServiceProvider.php': provider });
    expect(found.start).toContain('APP_ENV=staging ');
    expect(notes(found)).toContain('forces HTTPS');
  });

  it.each([
    ['^8.3', true],
    ['^8.2|^8.3', true],
    ['^7.4 || ^8.0', true],
    ['>=8.2', true],
    ['>= 8.4.1', true],
    ['8.*', true],
    ['*', true],
    ['~8.4', true],
    ['8.1 - 8.5', true],
    ['<8.6', true],
    ['~8.4.0', false],
    ['8.3.*', false],
    ['^7.4', false],
    ['>=8.1 <8.5', false],
    ['>=8.1,<8.5', false],
    ['8.1 - 8.4', false],
    ['^8.6', false],
    [undefined, true],
  ])('PHP 8.5 fits %s: %s', (constraint, fits) => {
    expect(allowsPhp(constraint, [8, 5])).toBe(fits);
  });

  it('knows which of its servers are for development', () => {
    expect(isDevServer('php artisan serve --port=$PORT')).toBe(true);
    expect(isDevServer('php artisan serve --port=$PORT --no-reload')).toBe(true);
    expect(app({ 'server.php': '' }).start).toMatch(
      / php -S 127\.0\.0\.1:\$PORT \.\.\/server\.php$/,
    );
    expect(isDevServer('php artisan octane:start --watch')).toBe(true);
    expect(isDevServer('php artisan octane:start')).toBe(false);
  });
});
