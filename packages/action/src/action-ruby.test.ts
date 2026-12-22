import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = join(import.meta.dirname, '../../../scripts/action-ruby.sh');
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RAILS = { Gemfile: 'gem "rails"\n', 'config/application.rb': '' };

/** A Ruby as far as the script looks: it prints its version, and starts unless it's broken. */
const ruby = (version: string): string =>
  `#!/bin/sh\ncase "$1" in\n  -e) echo ${version} ;;\n  *) ${version === 'broken' ? 'exit 1' : 'exit 0'} ;;\nesac\n`;

class Machine {
  readonly root = mkdtempSync(join(tmpdir(), 'pairrun-ruby-'));
  readonly app = join(this.root, 'repo/apps/shop');
  readonly tools = join(this.root, 'tools/Ruby');

  /** `path` is the Ruby on PATH (none by default), `online` the versions there are to download. */
  constructor(
    files: Record<string, string>,
    options: {
      readonly tools?: readonly string[];
      readonly path?: { readonly ruby: string; readonly bundler: boolean };
      readonly online?: Readonly<Record<string, string>>;
    } = {},
  ) {
    dirs.push(this.root);
    this.write('repo/apps/shop/.keep', '');
    for (const [path, text] of Object.entries(files)) this.write(`repo/apps/shop/${path}`, text);
    mkdirSync(this.tools, { recursive: true });
    for (const version of options.tools ?? ['3.2.11', '3.3.14', '3.4.13', '4.0.10']) {
      this.program(`tools/Ruby/${version}/${ARCH}/bin/ruby`, ruby(version));
    }
    const { path, online } = options;
    this.program('bin/ruby', path === undefined ? '#!/bin/sh\nexit 127\n' : ruby(path.ruby));
    this.program('bin/bundle', `#!/bin/sh\nexit ${path?.bundler === true ? '0' : '127'}\n`);
    // GitHub's addresses, without the network. Each call leaves a line.
    const cases = Object.entries(online ?? {}).map(([version, kind]) => {
      this.program(`builds/${version}/${ARCH}/bin/ruby`, ruby(kind));
      return `  */ruby-${version}-ubuntu-24.04-${ARCH}.tar.gz) tar -czf "$out" -C '${this.root}/builds/${version}' ${ARCH} ;;`;
    });
    this.program(
      'bin/curl',
      `#!/bin/bash
echo "$*" >> '${this.root}/curl.log'
for word; do url="$word"; [ "$previous" = --output ] && out="$word"; previous="$word"; done
case "$url" in
${cases.join('\n')}
  *versions.json) ${online === undefined ? 'exit 6' : `printf '{\\n  "ruby": [\\n    "3.1.0-preview1", "3.1.6", "3.1.7", "3.9.1"\\n  ],\\n  "jruby": [ "10.0.0" ] }'`} ;;
  *) exit 22 ;;
esac
`,
    );
  }

  write(path: string, text: string): void {
    mkdirSync(dirname(join(this.root, path)), { recursive: true });
    writeFileSync(join(this.root, path), text);
  }

  program(path: string, text: string): void {
    this.write(path, text);
    chmodSync(join(this.root, path), 0o755);
  }

  git(...args: string[]): string {
    const author = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
    return execFileSync('git', [...author, ...args], {
      cwd: join(this.root, 'repo'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  }

  /** As GitHub runs a step: bash stops at the first error. */
  bash(command: string): string {
    return execFileSync('bash', ['-euo', 'pipefail', '-c', `source "$0"; ${command}`, SCRIPT], {
      encoding: 'utf8',
      env: {
        PATH: `${join(this.root, 'bin')}:${process.env['PATH'] ?? ''}`,
        RUNNER_TOOL_CACHE: join(this.root, 'tools'),
        GITHUB_OUTPUT: join(this.root, 'output'),
        APP: this.app,
        REPO: join(this.root, 'repo'),
      },
    }).trim();
  }

  version(): string {
    return this.bash('pairrun_ruby_version "$APP" "$REPO"');
  }

  /** The folder for PATH (its version), what the step says, and the cache key's part. */
  run(base = ''): { readonly picked: string; readonly said: string; readonly key: string } {
    const said = join(this.root, 'said');
    const out = this.bash(`pairrun_ruby "$APP" "$APP/pairrun.yml" "${base}" 2> '${said}'`);
    const output = join(this.root, 'output');
    return {
      picked: out.replace(`${this.tools}/`, '').replace(`/${ARCH}/bin`, ''),
      said: readFileSync(said, 'utf8'),
      key: existsSync(output) ? readFileSync(output, 'utf8').trim() : '',
    };
  }

  get downloads(): string[] {
    const log = join(this.root, 'curl.log');
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  }
}

describe('scripts/action-ruby.sh: the version an app asks for (§13 M34)', () => {
  it.each([
    [{ '.ruby-version': 'ruby-3.4.7\n' }, '3.4.7'],
    [{ '.ruby-version': '3.4\r\n' }, '3.4'],
    [{ '.ruby-version': '2.7.8-p225' }, '2.7.8'],
    [{ '.ruby-version': 'jruby-10.0.8.0\n' }, 'jruby'],
    [{ '.tool-versions': 'nodejs 24.1.0\r\nruby 4.0.1\r\n' }, '4.0.1'],
    [{ 'mise.toml': '[tools]\nnode = "24"\nruby = "3.3"\n' }, '3.3'],
    [{ '.mise.toml': '[tools]\nruby = { version = "3.3.1" }\n' }, '3.3.1'],
    [{ Gemfile: 'ruby "3.2.2"\n' }, '3.2.2'],
    [{ Gemfile: "ruby('= 3.2.2') # not '9.9.9'\r\n" }, '3.2.2'],
    [{ Gemfile: 'ruby "3.4"\n' }, '3.4.0'],
    [{ Gemfile: 'ruby "~> 3.3.0"\n' }, '~> 3.3.0'],
    [{ Gemfile: "ruby '>= 3.2', '< 3.4'\n" }, '>= 3.2,< 3.4'],
    [{ Gemfile: 'ruby "3.3.1", patchlevel: "55"\n' }, '3.3.1'],
    [{ Gemfile: 'ruby "3.1.4", engine: "jruby", engine_version: "9.4"\n' }, 'jruby'],
    [{ Gemfile: 'ruby file: ".ruby-version"\n', '.ruby-version': '3.4.7' }, '3.4.7'],
    [{ Gemfile: '# ruby "3.2.2"\ngem "ruby-vips", "2.2.0"\n' }, ''],
    [{ 'Gemfile.lock': 'GEM\n    ruby (1.2.3)\n\nRUBY VERSION\r\n   ruby 3.3.5p100\r\n' }, '3.3.5'],
    // A folder above, up to the repository's; not further.
    [{ '../../.ruby-version': '3.3.6\n' }, '3.3.6'],
    [{ '../.tool-versions': 'ruby 3.3.7\n', '../../.ruby-version': '3.3.6\n' }, '3.3.7'],
    [{ '../../../.ruby-version': '3.3.6\n' }, ''],
    [{ Gemfile: 'ruby ">= 3.2"\n', '../../.ruby-version': '3.3.6\n' }, '3.3.6'],
    [{ Gemfile: 'ruby "3.2.2"\n', '../../.ruby-version': '3.3.6\n' }, '3.2.2'],
    [{}, ''],
  ])('%j: %s', (files, version) => {
    expect(new Machine(files).version()).toBe(version);
  });
});

describe('scripts/action-ruby.sh: the Ruby an app gets (§13 M34)', () => {
  it.each([
    ['', '3.4.13'],
    ['ruby "3.3.14"', '3.3.14'],
    ['ruby "~> 3.3.0"', '3.3.14'],
    ['ruby "~> 3.2"', '3.4.13'],
    ['ruby ">= 3.2", "< 3.4"', '3.3.14'],
    ['ruby "> 3.3.14", "<= 3.4.13"', '3.4.13'],
    ['ruby ">= 3.4", "!= 3.4.13"', '4.0.10'],
  ])("takes one from the machine's tool folder: %s", (line, picked) => {
    const machine = new Machine({ ...RAILS, Gemfile: `${line}\n` });
    expect(machine.run()).toMatchObject({ picked, key: `key=-ruby-${picked}` });
    expect(machine.downloads).toEqual([]);
  });

  it("prefers Gemfile.lock's line in a range", () => {
    const lock = 'RUBY VERSION\n   ruby 3.3.5p100\n';
    const machine = new Machine({ ...RAILS, Gemfile: 'ruby ">= 3.2"\n', 'Gemfile.lock': lock });
    expect(machine.run().picked).toBe('3.3.14');
  });

  it('keeps one that is on PATH, has Bundler and fits', () => {
    const run = (version: string, bundler: boolean, wanted = ''): string =>
      new Machine({ ...RAILS, '.ruby-version': wanted }, { path: { ruby: version, bundler } }).run()
        .picked;
    expect(run('3.1.4', true)).toBe('');
    expect(run('3.3.1', true, '3.3')).toBe('');
    expect(run('3.3.1', true, '3.4')).toBe('3.4.13');
    // GitHub's own.
    expect(run('3.3.8', false)).toBe('3.4.13');
    const path = { ruby: '3.1.4', bundler: true };
    expect(new Machine(RAILS, { path }).run().key).toBe('key=-ruby-3.1.4');
  });

  it('does nothing for other apps', () => {
    const picked = (files: Record<string, string>): string => {
      const { picked: found, said, key } = new Machine(files).run();
      expect(said + key).toBe('');
      return found;
    };
    expect(picked({ 'config/application.rb': '' })).toBe('');
    expect(picked({ Gemfile: 'gem "cocoapods"\n' })).toBe('');
    expect(picked({ Gemfile: '', 'pairrun.yml': 'app:\n  start: node x.js # not ruby\n' })).toBe(
      '',
    );
    expect(picked({ ...RAILS, 'pairrun.yml': 'app:\n  compose: compose.yml\n' })).toBe('');
    const sinatra = { Gemfile: '', 'pairrun.yml': 'app:\n  start: bundle exec rackup\n' };
    expect(new Machine(sinatra).run().picked).toBe('3.4.13');
  });

  it('downloads what the machine lacks, with time limits, and leaves nothing half done', () => {
    const machine = new Machine(
      { ...RAILS, '.ruby-version': '3.3.1' },
      { online: { '3.3.1': 'ok' } },
    );
    expect(machine.run()).toMatchObject({ picked: '3.3.1', key: 'key=-ruby-3.3.1' });
    for (const call of machine.downloads)
      expect(call).toMatch(/--connect-timeout 10 --max-time 120/);
    expect(readdirSync(join(machine.tools, '3.3.1')).toSorted()).toEqual([
      ARCH,
      `${ARCH}.complete`,
    ]);
    expect(readdirSync(machine.tools).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('downloads the newest patch of a two-part version or a range', () => {
    const online = { '3.1.7': 'ok' };
    expect(new Machine({ ...RAILS, '.ruby-version': '3.1' }, { online }).run().picked).toBe(
      '3.1.7',
    );
    const range = { ...RAILS, Gemfile: 'ruby "~> 3.1.0"\n' };
    expect(new Machine(range, { online }).run().picked).toBe('3.1.7');
  });

  it.each([
    ['no such build', '9.9.9', {}],
    ['no network', '3.1', undefined],
    ['a build that does not start', '3.3.1', { '3.3.1': 'broken' }],
  ])('warns when it has none to offer: %s', (_, wanted, online) => {
    const machine = new Machine(
      { ...RAILS, '.ruby-version': wanted },
      online === undefined ? {} : { online },
    );
    const { picked, said, key } = machine.run();
    expect(picked).toBe('');
    expect(key).toBe('key=-ruby-none');
    expect(said).toContain(`::warning title=pairrun::The app needs Ruby ${wanted} with Bundler.`);
    expect(readdirSync(machine.tools).filter((name) => name.startsWith('.'))).toEqual([]);
    expect(existsSync(join(machine.tools, wanted, ARCH))).toBe(false);
  });

  it('leaves JRuby to a step of the workflow', () => {
    const { picked, said } = new Machine({ ...RAILS, '.ruby-version': 'jruby-9.4\n' }).run();
    expect(picked).toBe('');
    expect(said).toContain('asks for jruby');
  });

  it("says when the PR's Ruby isn't base's", () => {
    const warns = (before: Record<string, string>, after: Record<string, string>): boolean => {
      const machine = new Machine({ ...RAILS, ...before });
      machine.git('init', '--quiet');
      machine.git('add', '--all');
      machine.git('commit', '--quiet', '--message', 'base');
      const base = machine.git('rev-parse', 'HEAD');
      for (const [path, text] of Object.entries(after))
        machine.write(`repo/apps/shop/${path}`, text);
      return machine.run(base).said.includes('::warning title=pairrun::This PR changes the app');
    };
    const gemfile = (version: string): Record<string, string> => ({
      Gemfile: `ruby "${version}"\n`,
    });
    expect(warns(gemfile('3.3.14'), gemfile('3.4.13'))).toBe(true);
    expect(warns(gemfile('3.4.13'), gemfile('3.4.13'))).toBe(false);
    expect(warns(gemfile('~> 3.2'), gemfile('3.4.13'))).toBe(false);
    expect(warns({ '../../.ruby-version': '3.3.14' }, { '../../.ruby-version': '3.4.13' })).toBe(
      true,
    );
    expect(warns({}, gemfile('3.4.13'))).toBe(false);
  });
});
