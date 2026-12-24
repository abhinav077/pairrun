import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { parseConfig } from '@pairrun/config';
import { afterEach, describe, expect, it } from 'vitest';

import { detectProject, isDevServer } from './init/detect.js';
import {
  calibrateStub,
  commandStub,
  measureStub,
  reportStub,
  trendStub,
  warmStub,
} from './init/templates.js';
import { badgeLine, parseInitArgs, runInit, type InitIo } from './init-command.js';

const ROOT = join(import.meta.dirname, '../../..');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A git repository with these files. */
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-init-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

async function init(
  dir: string,
  argv: string[] = ['--yes'],
  answers?: string[],
): Promise<{ code: number; out: string }> {
  let out = '';
  const queue = [...(answers ?? [])];
  const io: InitIo = {
    cwd: dir,
    stdout: (text) => (out += text),
    stderr: (text) => (out += text),
    isPrivateRepo: () => false,
    ...(answers === undefined
      ? {}
      : {
          ask: (question) => {
            out += question;
            return Promise.resolve(queue.shift() ?? '');
          },
        }),
  };
  const args = parseInitArgs(argv);
  if (args === 'help') throw new Error('help');
  return { code: await runInit(args, io), out };
}

const read = (dir: string, path: string): string => readFileSync(join(dir, path), 'utf8');

const NEXT_APP = {
  'package.json': JSON.stringify({
    scripts: { dev: 'next dev', build: 'next build', start: 'next start', seed: 'node seed.js' },
    dependencies: { next: '16.0.0', pg: '8.0.0' },
  }),
  'package-lock.json': '{}',
  'docker-compose.db.yml': 'services:\n  db:\n    image: postgres:17\n',
  'seed.js': "import { pool } from './db.js';\nawait pool.query('SELECT 1');\n",
  'db.js': 'export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });\n',
};

describe('pairrun init', () => {
  it('writes the README stubs word for word', () => {
    const readme = read(ROOT, 'README.md');
    expect(readme).toContain(`\`\`\`yaml\n${measureStub()}\`\`\``);
    expect(readme).toContain(`\`\`\`yaml\n${reportStub()}\`\`\``);
    expect(readme).toContain(`\`\`\`yaml\n${commandStub()}\`\`\``);
    expect(readme).toContain(
      `\`\`\`yaml\n${calibrateStub('pairrun.yml', [{ file: 'perf/home.spec.ts' }])}\`\`\``,
    );
    expect(readme).toContain(`\`\`\`yaml\n${warmStub()}\`\`\``);
  });

  it('sets up a Next.js app with a Postgres service file, without asking', async () => {
    const dir = repo(NEXT_APP);
    const { code, out } = await init(dir);
    expect(code).toBe(0);
    const config = parseConfig(read(dir, 'pairrun.yml'));
    expect(config.app).toMatchObject({
      mode: 'commands',
      build: 'npm ci && npm run build',
      start: 'npm start',
      services: 'docker-compose.db.yml',
      seed: 'npm run seed',
      database: { service: 'db', urlEnv: 'DATABASE_URL' },
    });
    expect(config.flows).toEqual([{ kind: 'file', file: 'perf/home.spec.ts', memory: false }]);
    expect(config.blocking).toBe(false);
    expect(read(dir, '.github/workflows/pairrun-measure.yml')).toBe(measureStub());
    expect(read(dir, '.github/workflows/pairrun-report.yml')).toBe(reportStub());
    // G16, G17: the calibration workflow watches pairrun.yml and the flows' folder; the badge
    // starts as "not calibrated".
    expect(read(dir, '.github/workflows/pairrun-calibrate.yml')).toBe(
      calibrateStub('pairrun.yml', [{ file: 'perf/home.spec.ts' }]),
    );
    // C1b: the warm-up workflow, on pushes to the default branch.
    expect(read(dir, '.github/workflows/pairrun-warm.yml')).toBe(warmStub());
    expect(read(dir, '.github/workflows/pairrun-command.yml')).toBe(commandStub());
    // §13 J3b: the weekly release check, with issues: write for its tracking issue.
    expect(read(dir, '.github/workflows/pairrun-trend.yml')).toBe(trendStub());
    expect(trendStub()).toContain("    - cron: '17 4 * * 1'\n");
    expect(trendStub()).toContain('  issues: write\n');
    expect(trendStub('app/pairrun.yml')).toContain('      config: app/pairrun.yml\n');
    expect(warmStub('app/pairrun.yml')).toContain('    with:\n      config: app/pairrun.yml\n');
    expect(JSON.parse(read(dir, '.github/pairrun-badge.json'))).toMatchObject({
      message: 'not calibrated',
      color: 'lightgrey',
    });
    expect(out).toContain('![pairrun](https://img.shields.io/endpoint?url=');
    expect(read(dir, 'perf/home.spec.ts')).toContain("test.step('open home'");
    expect(out).toContain('Next.js');
  });

  it("copies testIdAttribute from the app's Playwright config (B1b)", async () => {
    const dir = repo({
      ...NEXT_APP,
      'playwright.config.ts': "export default { use: { testIdAttribute: 'data-test' } };\n",
    });
    expect((await init(dir)).code).toBe(0);
    expect(parseConfig(read(dir, 'pairrun.yml')).testIdAttribute).toBe('data-test');

    const usual = repo({
      ...NEXT_APP,
      'playwright.config.ts': "export default { use: { testIdAttribute: 'data-testid' } };\n",
    });
    expect((await init(usual)).code).toBe(0);
    expect(read(usual, 'pairrun.yml')).not.toContain('test_id_attribute');
  });

  it('reads the example shop', () => {
    const detection = detectProject(join(ROOT, 'examples/shop'));
    expect(detection.framework).toBe('Next.js');
    expect(detection.seed).toBe('npm run seed');
    expect(detection.health).toBe('/healthz');
    const dbFile = detection.compose.find((file) => file.file === 'docker-compose.db.yml');
    expect(dbFile?.postgres).toEqual(['db']);
    // docker-compose.yml includes the database file and builds the app.
    const whole = detection.compose.find((file) => file.file === 'docker-compose.yml');
    expect(whole?.appServices).toEqual([{ name: 'web', port: 3000 }]);
    expect(whole?.postgres).toEqual(['db']);
  });

  it('reads the Express and Django examples (M29)', () => {
    const library = detectProject(join(ROOT, 'examples/express-library'));
    expect(library).toMatchObject({
      framework: 'Express',
      build: 'npm ci',
      start: 'npm start',
      seed: 'npm run seed',
      health: '/healthz',
      postgres: { urlEnv: 'DATABASE_URL' },
    });
    const tasks = detectProject(join(ROOT, 'examples/django-tasks'));
    expect(tasks).toMatchObject({
      framework: 'Django',
      build: 'python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt',
      start: '.venv/bin/python -m gunicorn config.wsgi --bind 127.0.0.1:$PORT',
      migrate: '.venv/bin/python manage.py migrate --noinput',
      seed: '.venv/bin/python manage.py seed',
      health: '/healthz',
      postgres: { urlEnv: 'DATABASE_URL' },
    });
    expect(tasks.notes).toEqual([
      expect.stringContaining('ALLOWED_HOSTS'),
      expect.stringContaining('app.database.queries: false'),
    ]);
  });

  it('sets up a Django app without asking (M29)', async () => {
    const dir = repo({
      'manage.py': "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')\n",
      'requirements.txt': 'Django>=5\ngunicorn\npsycopg2-binary\n',
      'shop/settings/base.py':
        "WSGI_APPLICATION = 'shop.wsgi.application'\nSTATIC_ROOT = BASE_DIR / 'static'\nDATABASES = {'default': env.db('POSTGRES_URL')}\nurl = os.environ['POSTGRES_URL']\n",
      'shop/urls.py': "urlpatterns = [path('health/', health)]\n",
      'docker-compose.db.yml': 'services:\n  db:\n    image: postgres:17\n',
    });
    const { code, out } = await init(dir);
    expect(code, out).toBe(0);
    const yaml = read(dir, 'pairrun.yml');
    expect(yaml).toContain(
      '  build: python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt && .venv/bin/python manage.py collectstatic --noinput',
    );
    expect(yaml).toContain(
      '  start: .venv/bin/python -m gunicorn shop.wsgi --bind 127.0.0.1:$PORT',
    );
    expect(yaml).toContain('  ready: /health/');
    expect(yaml).toContain('  seed: .venv/bin/python manage.py migrate --noinput');
    expect(yaml).toContain('url_env: POSTGRES_URL');
    expect(out).toContain('guide/django.md');
  });

  it("writes no seed for a Django app whose database may not be pairrun's", async () => {
    const setup = async (
      driver: string,
      database: string,
    ): Promise<{ yaml: string; out: string }> => {
      const dir = repo({
        'manage.py': "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')\n",
        'requirements.txt': `Django>=5\ngunicorn\n${driver}\n`,
        'shop/settings.py': `WSGI_APPLICATION = 'shop.wsgi.application'\nDATABASES = {'default': ${database}}\n`,
      });
      const { code, out } = await init(dir);
      expect(code, out).toBe(0);
      return { yaml: read(dir, 'pairrun.yml'), out };
    };
    const engine = (name: string): string =>
      `{'ENGINE': 'django.db.backends.${name}', 'HOST': 'db.example.com'}`;
    for (const [driver, database] of [
      ['psycopg', engine('postgresql')],
      ['mysqlclient', engine('mysql')],
      ['mysql-connector-python', "env.db('DATABASE_URL')"],
    ] as const) {
      const { yaml, out } = await setup(driver, database);
      expect(yaml, database).not.toMatch(/^ {2}seed: /m);
      expect(out).toContain('no app.seed');
      expect(out).toContain('set it to: .venv/bin/python manage.py migrate --noinput');
      expect(out).not.toContain('no seed command was found');
    }
    expect((await setup('psycopg', "env.db('DATABASE_URL')")).yaml).toMatch(/^ {2}seed: /m);
    const mysql = await setup('mysqlclient', "env.db('MYSQL_DATABASE_URL')");
    expect(mysql.yaml).toMatch(/^ {2}seed: /m);
    expect(mysql.yaml).toContain('service: db  # MySQL: reset between runs\n');
    expect(mysql.yaml).toContain('url_env: MYSQL_DATABASE_URL');
    expect(mysql.out).toContain('database db (MySQL), address in MYSQL_DATABASE_URL');
    expect((await setup('', engine('sqlite3'))).yaml).toMatch(/^ {2}seed: /m);
  });

  it("names a Django app's SQLite file only when it is certain where it is (§13 M39)", () => {
    const django = (settings: string, at = 'shop/settings.py') =>
      detectProject(
        repo({
          'manage.py': "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')\n",
          'requirements.txt': 'Django>=5\ngunicorn\n',
          [at]: settings,
        }),
      );
    const engine = "'ENGINE': 'django.db.backends.sqlite3', 'NAME': ";
    const base = 'BASE_DIR = Path(__file__).resolve().parent.parent\n';
    const name = `DATABASES = {'default': {${engine}BASE_DIR / 'db.sqlite3'}}\n`;
    expect(django(base + name).sqlite).toEqual(['db.sqlite3']);
    // As `django-admin startproject` writes it: other settings, with quotes, right below.
    const started = `# Build paths inside the project like this: BASE_DIR / 'subdir'.\n${base}\n\n# Quick-start development settings\n\nSECRET_KEY = 'django-insecure-x'\n\n${name}`;
    expect(django(started).sqlite).toEqual(['db.sqlite3']);
    expect(django(started).notes.join('\n')).not.toContain('without any setup');
    const older =
      "BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))\nDATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': os.path.join(BASE_DIR, 'data/db.sqlite3')}}\n";
    expect(django(older).sqlite).toEqual(['data/db.sqlite3']);
    const deep = base.replace('.parent.parent', '.parent.parent.parent') + name;
    expect(django(deep, 'shop/settings/base.py').sqlite).toEqual(['db.sqlite3']);
    const address = `${base}DATABASES = {'default': dj_database_url.config(default=f"sqlite:///{BASE_DIR / 'db.sqlite3'}")}\n`;
    expect(django(address)).toMatchObject({ sqlite: ['db.sqlite3'], unset: ['DATABASE_URL'] });
    // Not certain: another folder, two files, or a name from somewhere else.
    for (const settings of [
      deep,
      `${base}${name}OTHER = BASE_DIR / 'b.sqlite3'\n`,
      `${base}DATABASES = {'default': {${engine}os.environ['DB_FILE']}}\n`,
    ]) {
      const found = django(settings);
      expect(found.sqlite, settings).toBeUndefined();
      expect(found.notes.join('\n')).toContain('app.sqlite');
    }
  });

  it("falls back to Django's own server, and says what that means", () => {
    const files = {
      'manage.py': "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'blog.settings')\n",
      'blog/settings.py': '',
    };
    const plain = detectProject(repo({ ...files, 'pyproject.toml': '', 'uv.lock': '' }));
    expect(plain.build).toBe('pipx run uv sync --frozen --no-dev');
    expect(plain.start).toBe('.venv/bin/python manage.py runserver --noreload 127.0.0.1:$PORT');
    expect(isDevServer(plain.start ?? '')).toBe(true);
    expect(plain.notes[0]).toContain('development server');
    expect(plain).not.toHaveProperty('postgres');
    const poetry = detectProject(
      repo({ ...files, 'pyproject.toml': 'gunicorn', 'poetry.lock': '' }),
    );
    expect(poetry.build).toContain('pipx run poetry install');
    expect(poetry.start).toContain('-m gunicorn blog.wsgi ');
  });

  it("starts Django with the server in the app's packages (M37)", () => {
    const start = (packages: string, settings = ''): ReturnType<typeof detectProject> =>
      detectProject(
        repo({
          'manage.py': "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'blog.settings')\n",
          'requirements.txt': `django\n${packages}\n`,
          'blog/settings.py': `WSGI_APPLICATION = 'blog.wsgi.application'\n${settings}`,
        }),
      );
    const asgi = "ASGI_APPLICATION = 'blog.asgi.application'\n";
    expect(start('granian[uvloop]>=2.7').start).toBe(
      '.venv/bin/python -m granian --interface wsgi --host 127.0.0.1 --port $PORT blog.wsgi:application',
    );
    expect(start('uvicorn', asgi).start).toBe(
      '.venv/bin/python -m uvicorn blog.asgi:application --host 127.0.0.1 --port $PORT',
    );
    expect(start('uvicorn\ngunicorn', asgi).start).toContain('-m gunicorn blog.wsgi');
    expect(start('uvicorn').start).toContain('runserver');
    const uwsgi = start('uwsgi>=2');
    expect(uwsgi.start).toContain('runserver');
    expect(uwsgi.notes[0]).toContain("the app's packages have uWSGI");
  });

  it('says where the app is when this folder has nothing to start (M37)', async () => {
    const dir = repo({
      'pyproject.toml': '',
      'src/manage.py': '',
      'docs/manage.py': '',
    });
    await expect(init(dir)).rejects.toThrow(
      'There is a Django app in src/: run init in that folder',
    );
    expect(detectProject(repo({ 'README.md': '' }))).not.toHaveProperty('below');
    expect(detectProject(repo({ 'manage.py': '', 'sub/manage.py': '' }))).not.toHaveProperty(
      'below',
    );
    // A server before pages that are only built, whatever the folders are called.
    const app = (framework: string, start = 'node server.js'): string =>
      JSON.stringify({ scripts: { start }, dependencies: { [framework]: '1' } });
    const below = (files: Record<string, string>): string | undefined =>
      detectProject(repo({ 'README.md': '', ...files })).below;
    expect(below({ 'app/package.json': app('vite'), 'server/package.json': app('express') })).toBe(
      'There is an Express app in server/',
    );
    expect(below({ 'apps/web/package.json': app('next') })).toBe(
      'There is a Next.js app in apps/web/',
    );
    expect(below({ 'tools/package.json': '{"scripts":{"start":"node x.js"}}' })).toBeUndefined();
  });

  it('shows a database that plain commands do not start, not only in the file (M37)', async () => {
    const { code, out } = await init(
      repo({
        'package.json': JSON.stringify({
          scripts: { start: 'node server.js' },
          dependencies: { express: '5', mongoose: '9' },
        }),
        'server.js': "import mongoose from 'mongoose';\n",
      }),
    );
    expect(code, out).toBe(0);
    expect(out).toContain('Note: the app uses MongoDB (mongoose)');
  });

  it('with two lock files, takes the one the CI or the Dockerfile installs from (M37)', () => {
    const files = {
      'package.json': '{"scripts":{"start":"node server.js"}}',
      'bun.lock': '',
      'package-lock.json': '{}',
    };
    const manager = (more: Record<string, string>): string | undefined =>
      detectProject(repo({ ...files, ...more })).packageManager;
    expect(manager({ Dockerfile: 'FROM node\nRUN npm ci\n' })).toBe('npm');
    expect(manager({ '.github/workflows/ci.yml': 'run: bun install\n' })).toBe('bun');
    // Nothing says, or both do: as before.
    expect(manager({})).toBe('bun');
    expect(manager({ Dockerfile: 'RUN npm install -g bun\n# npm ci\n' })).toBe('bun');
    expect(manager({ Dockerfile: 'RUN npm ci\nRUN bun install\n' })).toBe('bun');
  });

  it('finds a way to install every kind of Python package list, or says there is none', () => {
    const app = (files: Record<string, string>): ReturnType<typeof detectProject> =>
      detectProject(
        repo({
          'manage.py': "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'blog.settings')\n",
          ...files,
        }),
      );
    expect(app({ Pipfile: 'django = "*"', 'Pipfile.lock': '{}' }).build).toBe(
      'PIPENV_VENV_IN_PROJECT=1 pipx run pipenv install --deploy',
    );
    expect(app({ 'requirements/local.txt': 'django' }).build).toContain(
      '-r requirements/local.txt',
    );
    expect(app({ 'pyproject.toml': '[project]\ndependencies = ["django"]\n' }).build).toBe(
      'pipx run uv sync --no-dev --no-install-project',
    );
    const none = app({ 'pyproject.toml': '[tool.black]\nline-length = 100\n' });
    expect(none).not.toHaveProperty('build');
    expect(none.notes.join('\n')).toContain('no list of Python packages found');
  });

  it('reads a Django app that also has a package.json for its CSS, and nested apps', () => {
    const files = {
      'manage.py': "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')\n",
      'requirements.txt': 'django\ngunicorn\npsycopg\nopentelemetry-sdk\n',
      'package.json': JSON.stringify({ devDependencies: { vite: '7' }, scripts: { dev: 'vite' } }),
      'shop/settings.py':
        "ROOT_URLCONF = 'shop.urls'\nDATABASES = {'default': {'NAME': os.environ['DB_NAME']}}\n",
      'shop/urls.py':
        "path('api/', include('apps.api.urls')), path('', include('apps.core.urls'))\n",
      'apps/api/urls.py': "path('healthz', ok)\n",
      'apps/core/urls.py': "path('health', ok)\n",
      'apps/core/management/commands/seed.py': '',
    };
    const found = detectProject(repo(files));
    expect(found).toMatchObject({
      framework: 'Django',
      seed: '.venv/bin/python manage.py seed',
      health: '/health',
      postgres: { urlEnv: 'DATABASE_URL' },
    });
    expect(found).not.toHaveProperty('packageManager');
    const notes = found.notes.join('\n');
    expect(notes).toContain("don't seem to read one database address");
    expect(notes).toContain('app.database.queries: false');
    expect(notes).toContain('package.json looks like');
    // A package.json that starts a server is the app.
    const node = { scripts: { start: 'node server.js' }, dependencies: { express: '5' } };
    expect(detectProject(repo({ ...files, 'package.json': JSON.stringify(node) })).start).toBe(
      'npm start',
    );
  });

  it('never overwrites with --yes, and asks otherwise', async () => {
    const dir = repo({ ...NEXT_APP, 'pairrun.yml': 'mine\n' });
    await init(dir);
    expect(read(dir, 'pairrun.yml')).toBe('mine\n');
    // Interactive: the schedule (Enter), then "overwrite pairrun.yml?" → y.
    const { out } = await init(dir, [], ['', 'y', 'n', 'n', 'n', 'n']);
    expect(out).toContain('pairrun.yml already exists. Overwrite it?');
    expect(read(dir, 'pairrun.yml')).toContain('version: 1');
  });

  it('uses Compose when the only Compose file runs both the app and Postgres', async () => {
    const dir = repo({
      'package.json': JSON.stringify({ scripts: { start: 'node server.js' } }),
      'compose.yaml':
        'services:\n  web:\n    build: .\n    ports: ["127.0.0.1:8080:80"]\n  db:\n    image: postgres:16-alpine\n',
    });
    await init(dir);
    expect(parseConfig(read(dir, 'pairrun.yml')).app).toMatchObject({
      mode: 'compose',
      compose: 'compose.yaml',
      service: 'web',
      port: 80,
      database: { service: 'db' },
    });
  });

  it('turns a Lighthouse CI config into url flows (--from-lhci)', async () => {
    const dir = repo({
      'lighthouserc.json': JSON.stringify({
        ci: {
          collect: {
            startServerCommand: 'node server.js',
            url: ['http://localhost:4000/', 'http://localhost:4000/pricing?plan=pro'],
          },
        },
      }),
    });
    await init(dir, ['--yes', '--from-lhci']);
    const config = parseConfig(read(dir, 'pairrun.yml'));
    expect(config.app).toMatchObject({ mode: 'commands', start: 'node server.js' });
    expect(config.flows).toEqual([
      { kind: 'url', url: '/', memory: false },
      { kind: 'url', url: '/pricing?plan=pro', memory: false },
    ]);
  });

  it('fails with --yes when it cannot tell how to start the app', async () => {
    const dir = repo({ 'index.html': '<h1>hi</h1>' });
    await expect(init(dir)).rejects.toThrow(/couldn't work out how to start the app/);
  });

  it('asks for the start command when it cannot tell', async () => {
    const dir = repo({ 'index.html': '<h1>hi</h1>' });
    await init(dir, [], ['npx serve -l $PORT', '', 'n']);
    expect(parseConfig(read(dir, 'pairrun.yml')).app).toMatchObject({
      start: 'npx serve -l $PORT',
    });
  });

  it('writes the schedule into the measure stub and pairrun.yml', async () => {
    const dir = repo(NEXT_APP);
    await init(dir, ['--yes', '--schedule', 'quick-then-full']);
    expect(parseConfig(read(dir, 'pairrun.yml')).run.mode).toBe('quick');
    expect(read(dir, '.github/workflows/pairrun-measure.yml')).toContain(
      "mode: ${{ inputs.mode || (github.event.action == 'ready_for_review' && 'full' || '') }}",
    );
    const label = measureStub('label', 'web/pairrun.yml');
    expect(label).toContain("contains(github.event.pull_request.labels.*.name, 'pairrun')");
    expect(label).toContain('config: web/pairrun.yml');
  });

  it('finds a health route in server code', () => {
    const dir = repo({
      'package.json': JSON.stringify({ scripts: { start: 'node src/server.js' } }),
      'src/server.js': "app.get('/health', (req, res) => res.send('ok'));\n",
    });
    expect(detectProject(dir).health).toBe('/health');
  });

  it('gives a Postgres app without Compose its own database file, migrations and notes', async () => {
    const dir = repo({
      'package.json': JSON.stringify({
        scripts: {
          build: 'next build',
          start: 'next start',
          'db:migrate': 'drizzle-kit migrate',
          'db:seed': 'tsx seed.ts',
        },
        dependencies: { next: '15.0.0', postgres: '3.4.5' },
      }),
      // Big, like a real one: the version is read from its first line.
      'pnpm-lock.yaml': `lockfileVersion: '9.0'\n${'#\n'.repeat(150_000)}`,
      'drizzle.config.ts':
        'export default { dbCredentials: { url: process.env.POSTGRES_URL! } };\n',
      'lib/db.ts': 'export const sql = postgres(process.env.POSTGRES_URL);\n',
      'seed.ts': "import { sql } from './lib/db';\nawait sql`SELECT 1`;\n",
      '.env.example': 'POSTGRES_URL=postgresql://***\nAUTH_SECRET=***\n',
    });
    const { out } = await init(dir);
    expect(parseConfig(read(dir, 'pairrun.yml')).app).toMatchObject({
      build: 'npx --yes pnpm@10 install --frozen-lockfile && npx --yes pnpm@10 build',
      services: 'docker-compose.pairrun-db.yml',
      seed: 'npx --yes pnpm@10 db:migrate && npx --yes pnpm@10 db:seed',
      database: { service: 'db', urlEnv: 'POSTGRES_URL' },
    });
    expect(read(dir, 'docker-compose.pairrun-db.yml')).toContain('image: postgres:17-alpine');
    expect(out).toContain('lists AUTH_SECRET.');
  });

  it("doesn't use a Compose file that runs the app's published image as the database file", async () => {
    const dir = repo({
      'package.json': JSON.stringify({
        scripts: { start: 'next start' },
        dependencies: { '@prisma/client': '6' },
      }),
      'prisma/schema.prisma':
        'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n',
      'docker-compose.yml':
        'services:\n  app:\n    image: ghcr.io/me/app:latest\n  db:\n    image: postgres:15-alpine\n',
      'src/app/api/heartbeat/route.ts': 'export function GET() {}\n',
    });
    await init(dir);
    expect(parseConfig(read(dir, 'pairrun.yml')).app).toMatchObject({
      services: 'docker-compose.pairrun-db.yml',
      ready: '/api/heartbeat',
      database: { service: 'db', urlEnv: 'DATABASE_URL' },
    });
  });

  it("uses package.json's engines.pnpm", () => {
    const dir = repo({
      'package.json': JSON.stringify({
        engines: { pnpm: '12.3.4' },
        scripts: { start: 'node s.js' },
      }),
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    });
    expect(detectProject(dir).start).toBe('npx --yes pnpm@12.3.4 start');
  });

  it('recognises dev servers', () => {
    for (const command of [
      'next dev',
      'vite',
      'vite --port 3000',
      'nodemon app.js',
      'python manage.py runserver',
    ]) {
      expect(isDevServer(command), command).toBe(true);
    }
    for (const command of [
      'next start',
      'vite build && vite preview',
      'node server.js',
      'npm start',
    ]) {
      expect(isDevServer(command), command).toBe(false);
    }
  });

  it('starts a production server when the start script is a dev server', () => {
    const dir = repo({
      'package.json': JSON.stringify({
        scripts: { build: 'vite build', start: 'vite' },
        devDependencies: { vite: '7.0.0' },
      }),
    });
    const detection = detectProject(dir);
    expect(detection.start).toBe('npx vite preview --port $PORT --strictPort');
    expect(detection.notes.join()).toMatch(/dev server/);
  });
});

describe('calibrateStub (G16)', () => {
  it('watches pairrun.yml and each flow folder, from where pairrun.yml is', () => {
    const stub = calibrateStub('app/pairrun.yml', [
      { file: 'perf/a.spec.ts' },
      { file: 'perf/b.spec.ts' },
      { file: 'home.spec.ts' },
      { url: '/' },
    ]);
    expect(stub).toContain("    paths: ['app/pairrun.yml', 'app/perf/**', 'app/**']");
    expect(stub).toContain('      config: app/pairrun.yml');
    expect(calibrateStub()).toContain("    paths: ['pairrun.yml']");
  });
});

describe('badgeLine (G17)', () => {
  it("fills in the repository's GitHub name and default branch", () => {
    const dir = repo({ 'package.json': '{}' });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/shop.git'], { cwd: dir });
    expect(badgeLine(dir)).toContain(
      `https://img.shields.io/endpoint?url=${encodeURIComponent('https://raw.githubusercontent.com/acme/shop/main/.github/pairrun-badge.json')}`,
    );
  });
});
