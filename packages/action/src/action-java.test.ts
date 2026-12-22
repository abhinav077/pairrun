import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = join(import.meta.dirname, '../../../scripts/action-java.sh');
const ARCH = process.arch === 'arm64' ? 'ARM64' : 'X64';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class Machine {
  readonly root = mkdtempSync(join(tmpdir(), 'pairrun-java-'));
  readonly app = join(this.root, 'repo/apps/shop');
  readonly env: Record<string, string> = {};

  /** GitHub's ubuntu-latest by default. The newest one is the default JAVA_HOME. */
  constructor(files: Record<string, string>, installed: readonly number[] = [11, 17, 21, 25]) {
    dirs.push(this.root);
    this.write('repo/apps/shop/.keep', '');
    for (const [path, text] of Object.entries(files)) this.write(`repo/apps/shop/${path}`, text);
    for (const version of installed) {
      this.env[`JAVA_HOME_${String(version)}_${ARCH}`] = this.java(
        `jvm/${String(version)}`,
        version,
      );
    }
    this.env['JAVA_HOME'] = join(this.root, `jvm/${String(installed.at(-1))}`);
    this.env['PAIRRUN_JVM_DIR'] = join(this.root, 'jvm');
  }

  /** What actions/setup-java does: JAVA_HOME, and JAVA_HOME_23_X64 like the machine's own. */
  setupJava(version: number): void {
    const home = this.java(`toolcache/Java_Temurin-Hotspot_jdk/${String(version)}/x64`, version);
    this.env['RUNNER_TOOL_CACHE'] = join(this.root, 'toolcache');
    this.env['JAVA_HOME'] = home;
    this.env[`JAVA_HOME_${String(version)}_${ARCH}`] = home;
  }

  /** A Java as far as the script looks. */
  java(path: string, version: number): string {
    this.write(`${path}/bin/java`, '#!/bin/sh\n');
    chmodSync(join(this.root, path, 'bin/java'), 0o755);
    this.write(`${path}/release`, `IMPLEMENTOR="x"\nJAVA_VERSION="${String(version)}.0.1"\n`);
    return join(this.root, path);
  }

  write(path: string, text: string): void {
    mkdirSync(dirname(join(this.root, path)), { recursive: true });
    writeFileSync(join(this.root, path), text);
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
        PATH: process.env['PATH'] ?? '',
        GITHUB_OUTPUT: join(this.root, 'output'),
        APP: this.app,
        REPO: join(this.root, 'repo'),
        ...this.env,
      },
    }).trim();
  }

  version(): string {
    return this.bash('pairrun_java_version "$APP" "$REPO"');
  }

  /** The folder for JAVA_HOME (its version), what the step says, and the cache key's part. */
  run(base = ''): { readonly picked: string; readonly said: string; readonly key: string } {
    const said = join(this.root, 'said');
    const out = this.bash(`pairrun_java "$APP" "$APP/pairrun.yml" "${base}" 2> '${said}'`);
    const output = join(this.root, 'output');
    return {
      picked: out.replace(join(this.root, 'jvm/'), ''),
      said: readFileSync(said, 'utf8'),
      key: existsSync(output) ? readFileSync(output, 'utf8').trim() : '',
    };
  }
}

const pom = (properties: string): Record<string, string> => ({
  'pom.xml': `<project>\n  <properties>\n    ${properties}\n  </properties>\n</project>\n`,
});

describe('scripts/action-java.sh: the version an app asks for (§13 M35)', () => {
  it.each<[Record<string, string>, string]>([
    [{ '.java-version': '21\n' }, '21'],
    [{ '.java-version': '1.8\r\n' }, '8'],
    [{ '.java-version': 'temurin-17.0.9\n' }, '17'],
    [{ '.java-version': 'openjdk64-11.0.2\n' }, '11'],
    [{ '.sdkmanrc': '# x\njava=21.0.5-tem\n' }, '21'],
    [{ '.tool-versions': 'nodejs 24.1.0\njava temurin-21.0.5+11.0.LTS\n' }, '21'],
    [{ 'mise.toml': '[tools]\njava = "zulu-17"\n' }, '17'],
    [{ '.mise.toml': '[tools]\njava = { version = "25" }\n' }, '25'],
    [pom('<java.version>21</java.version>'), '21'],
    [pom('<maven.compiler.target>1.8</maven.compiler.target>'), '8'],
    [
      pom('<java.version>17</java.version><maven.compiler.release>21</maven.compiler.release>'),
      '21',
    ],
    [pom('<java.version>${jdk}</java.version><jdk>21</jdk>'), '21'],
    [
      {
        'build.gradle.kts':
          'java { toolchain { languageVersion.set(JavaLanguageVersion.of(libs.versions.java.get().toInt())) } }\n',
        '../../gradle/libs.versions.toml': '[versions]\njava = "21"\nspring = "4.2.1"\n',
      },
      '21',
    ],
    [
      {
        'build.gradle.kts': 'kotlin { jvmToolchain(libs.versions.jvm.target.get().toInt()) }\n',
        'gradle/libs.versions.toml': '[versions]\njvm-target = { strictly = "25" }\n',
      },
      '25',
    ],
    [
      {
        'build.gradle':
          'toolchain { languageVersion = JavaLanguageVersion.of(project.property("java.version")) }\n',
        'gradle.properties': 'version=3\njava.version = 21\n',
      },
      '21',
    ],
    [
      {
        'build.gradle': 'sourceCompatibility = javaVersion\n',
        'gradle.properties': 'javaVersion=11\n',
      },
      '11',
    ],
    [
      {
        'build.gradle':
          'ext {\n  jdk = 21\n}\njava.toolchain.languageVersion = JavaLanguageVersion.of(jdk)\n',
      },
      '21',
    ],
    [
      {
        'build.gradle.kts':
          'val jdk = JavaVersion.VERSION_21\njava {\n  sourceCompatibility = jdk\n}\n',
      },
      '21',
    ],
    // A script of the build's own.
    [
      {
        'build.gradle': "plugins { id 'shop.java' }\n",
        '../../buildSrc/src/main/groovy/shop.java.gradle':
          'java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }\n',
      },
      '21',
    ],
    // Named, but not in a file this reads.
    [pom('<java.version>${jdk}</java.version>'), '?'],
    [{ 'build.gradle': 'sourceCompatibility = versions.java\n' }, '?'],
    [{ 'build.gradle.kts': 'jvmToolchain(libs.versions.java.get().toInt())\n' }, '?'],
    [{ 'build.gradle': 'sourceCompatibility = JavaVersion.current()\n' }, ''],
    [{ 'build.gradle': 'toolchain { languageVersion = JavaLanguageVersion.of(21) }\n' }, '21'],
    [{ 'build.gradle.kts': 'kotlin {\n  jvmToolchain(17)\n}\n' }, '17'],
    [{ 'build.gradle': "sourceCompatibility = '11'\n" }, '11'],
    [{ 'build.gradle': 'sourceCompatibility = JavaVersion.VERSION_17\n' }, '17'],
    [{ 'build.gradle': 'sourceCompatibility = JavaVersion.VERSION_1_8\n' }, '8'],
    [{ 'build.gradle': '// sourceCompatibility = 11\n' }, ''],
    [{ '.java-version': '25', ...pom('<java.version>17</java.version>') }, '25'],
    // A folder above, up to the repository's; not further.
    [{ 'pom.xml': '<project/>', '../../pom.xml': '<java.version>21</java.version>' }, '21'],
    [{ '../../../.java-version': '21\n' }, ''],
    [{}, ''],
  ])('%j: %s', (files, version) => {
    expect(new Machine(files).version()).toBe(version);
  });
});

describe('scripts/action-java.sh: the Java an app gets (§13 M35)', () => {
  const asks = (version: string): Record<string, string> =>
    pom(`<java.version>${version}</java.version>`);

  it.each([
    ['8', '11'],
    ['17', '17'],
    ['19', '21'],
    ['25', '25'],
  ])('is the smallest that is new enough: %s', (wanted, picked) => {
    expect(new Machine(asks(wanted)).run()).toMatchObject({ picked, key: `key=-java-${picked}` });
  });

  it('is 17 when nothing is named', () => {
    expect(new Machine({ 'pom.xml': '<project/>' }).run().picked).toBe('17');
  });

  it('warns when the machine has none', () => {
    const { picked, said, key } = new Machine(asks('27')).run();
    expect(picked).toBe('');
    expect(key).toBe('key=-java-none');
    expect(said).toContain('::warning title=pairrun::The app needs Java 27');
  });

  it('keeps one that a step of the workflow set up', () => {
    const machine = new Machine(asks('21'));
    machine.env['JAVA_HOME'] = machine.java('toolcache/Java_Zulu/23/x64', 23);
    const { picked, said, key } = machine.run();
    expect(picked).toBe('');
    expect(key).toBe('key=-java-23');
    expect(said).toContain('the Java 23 that is set up already');
  });

  it.each([
    ['17', 25],
    ['17', 21],
    ['25', 17],
    ['${jdk}', 21],
  ])('keeps the one of actions/setup-java: %s with %i', (wanted, version) => {
    const machine = new Machine(asks(wanted));
    machine.setupJava(version);
    const { picked, said, key } = machine.run();
    expect(picked).toBe('');
    expect(key).toBe(`key=-java-${String(version)}`);
    expect(said).toContain(`the Java ${String(version)} that is set up already`);
  });

  it("keeps the machine's own, and says so, when a version is named that it can't read", () => {
    const { picked, said, key } = new Machine(asks('${jdk}')).run();
    expect(picked).toBe('');
    expect(key).toBe('key=-java-25');
    expect(said).toContain("names a Java version in a way pairrun can't read");
  });

  it('does nothing for other apps, so their cache keys stay', () => {
    const quiet = (files: Record<string, string>): void => {
      expect(new Machine(files).run()).toEqual({ picked: '', said: '', key: '' });
    };
    quiet({ 'package.json': '{}' });
    quiet({ ...asks('21'), 'pairrun.yml': 'app:\n  compose: compose.yml\n  service: java\n' });
    quiet({
      ...asks('21'),
      'pairrun.yml': 'app:\n  start: node java-docs.js # not java -jar\n',
    });
    // A flow, a folder or a page with the name isn't a command.
    quiet({
      ...asks('21'),
      'pairrun.yml':
        'app:\n  build: npm ci\n  start: npm start\n  ready: /java\nflows:\n  - url: /docs/java\n  - java.flow.ts\n',
    });
    const lines = {
      'pairrun.yml':
        'app:\n  build: |\n    npm ci\n    ./gradlew bootJar\n  start: node x.js\nflows:\n  - url: /\n',
    };
    expect(new Machine(lines).run().picked).toBe('17');
    const jar = { 'pairrun.yml': 'app:\n  start: PORT=$PORT java -jar app.jar\n' };
    expect(new Machine(jar).run().picked).toBe('17');
  });

  it('is new enough for base too', () => {
    const run = (before: string, after: string): ReturnType<Machine['run']> => {
      const machine = new Machine(asks(before));
      machine.git('init', '--quiet');
      machine.git('add', '--all');
      machine.git('commit', '--quiet', '--message', 'base');
      const base = machine.git('rev-parse', 'HEAD');
      machine.write('repo/apps/shop/pom.xml', asks(after)['pom.xml'] ?? '');
      return machine.run(base);
    };
    expect(run('25', '21').picked).toBe('25');
    expect(run('17', '21')).toMatchObject({ picked: '21' });
    expect(run('17', '21').said).toContain('base asks for Java 17');
    expect(run('21', '21').said).not.toContain('base asks');
  });
});
