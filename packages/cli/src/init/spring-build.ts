/**
 * Reads a Maven or Gradle build without running it (spec §13 M35): where the Spring Boot app is,
 * what it depends on, and which folders' code goes into it.
 */

import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

import { listDirs, listFiles, readText, readTextUpTo } from './files.js';

export interface Dependency {
  readonly group: string;
  readonly name: string;
}

export interface SpringBuild {
  readonly tool: 'maven' | 'gradle';
  /** The build's top folder, with the wrapper and the settings. */
  readonly root: string;
  /** The folder of the part that is the app. */
  readonly app: string;
  /** Gradle's name for the app's part, where its folder has another: `web` in apps/web. */
  readonly project?: string;
  /** The app's folder, and those of the build's other parts whose code goes into it. */
  readonly parts: readonly string[];
  /** What the app runs with; not what only its tests or development tools use. */
  readonly dependencies: readonly Dependency[];
  /** The build files that say how the app is built, without comments. */
  readonly files: readonly { readonly path: string; readonly text: string }[];
  /** Something this can't see into: a parent or a plugin from somewhere else. */
  readonly unseen?: string;
  /** `unseen` may be a project of this build: settings.gradle gives them other names than their folders. */
  readonly renamed?: boolean;
  readonly war: boolean;
}

const BUILD_FILES = ['pom.xml', 'build.gradle.kts', 'build.gradle'];
const MAIN =
  /@SpringBootApplication\b|@EnableAutoConfiguration\b|\bSpringApplication\s*\.\s*run\b|\brunApplication\s*</;

/** The Spring Boot apps in this folder's build: itself, or parts of it. */
export function springApps(dir: string): string[] {
  // A Gradle build can have only its settings at the top.
  if (buildFile(dir) === undefined && gradleSettings(dir) === undefined) return [];
  if (isApp(dir)) return [dir];
  const apps = partsBelow(dir).filter(
    (part) => !/(^|[/-])tests?([/-]|$)/i.test(relative(dir, part)) && isApp(part),
  );
  // Next to the real one there are often some that only show how it is used.
  const real = apps.filter(
    (part) => !/(^|[/-])(samples?|examples?|demos?)([/-]|$)/i.test(relative(dir, part)),
  );
  return real.length > 0 ? real : apps;
}

function isApp(dir: string): boolean {
  return (
    buildFile(dir) !== undefined &&
    sourceFilesOf(dir).files.some((path) => MAIN.test(withoutComments(readText(path))))
  );
}

function buildFile(dir: string): string | undefined {
  return BUILD_FILES.find((name) => existsSync(join(dir, name)));
}

function gradleSettings(dir: string): string | undefined {
  return ['settings.gradle', 'settings.gradle.kts'].find((name) => existsSync(join(dir, name)));
}

const SKIPPED = new Set(['node_modules', 'target', 'build', 'out', 'bin', 'src', 'dist']);

/** The folders below with a build file of their own. */
function partsBelow(dir: string, depth = 0): string[] {
  if (depth > 3) return [];
  return listDirs(dir)
    .filter((name) => !SKIPPED.has(name))
    .flatMap((name) => {
      const path = join(dir, name);
      return [...(buildFile(path) === undefined ? [] : [path]), ...partsBelow(path, depth + 1)];
    });
}

export function readBuild(app: string): SpringBuild {
  // A folder can have both; Maven's file is then as good as Gradle's.
  return existsSync(join(app, 'pom.xml')) ? readMaven(app) : readGradle(app);
}

// ---------------------------------------------------------------------------
// Maven
// ---------------------------------------------------------------------------

/** Parents that only bring versions and Spring's own plugins. */
const PLAIN_PARENTS =
  /^(org\.springframework\.boot|org\.springframework\.cloud|io\.spring\.platform)$/;

function readMaven(app: string): SpringBuild {
  const read = (dir: string): string => readXml(join(dir, 'pom.xml'));
  let root = app;
  for (const dir of foldersAbove(app)) {
    const listed = [...read(dir).matchAll(/<module>\s*([^<\s]+)\s*<\/module>/g)].map((match) =>
      resolve(dir, match[1] ?? ''),
    );
    if (listed.includes(root)) root = dir;
  }
  const parts = [root, ...(root === app ? [] : partsBelow(root))];
  const byName = new Map(parts.map((dir) => [ownTag(read(dir), 'artifactId') ?? '', dir]));

  const files: { path: string; text: string }[] = [];
  const dependencies = new Map<string, Dependency>();
  const properties = new Map<string, Set<string>>();
  const used = new Set<string>();
  let unseen: string | undefined;
  const visit = (dir: string, isParent: boolean): void => {
    if (!isParent) {
      if (used.has(dir)) return;
      used.add(dir);
    }
    const path = join(dir, 'pom.xml');
    if (files.some((file) => file.path === path)) return;
    const text = read(dir);
    files.push({ path, text });
    // Every value a name has here: which one counts can depend on a profile.
    const define = (name: string, value: string | undefined): void => {
      if (value !== undefined) properties.set(name, (properties.get(name) ?? new Set()).add(value));
    };
    for (const [, block = ''] of text.matchAll(/<properties>([\s\S]*?)<\/properties>/g)) {
      for (const [, name = '', value = ''] of block.matchAll(/<([\w.-]+)>\s*([^<]*?)\s*<\/\1>/g)) {
        define(name, value);
      }
    }
    for (const name of ['groupId', 'artifactId']) {
      for (const of of ['project', 'pom']) define(`${of}.${name}`, ownTag(text, name));
      define(
        `project.parent.${name}`,
        tag(/<parent>([\s\S]*?)<\/parent>/.exec(text)?.[1] ?? '', name),
      );
    }
    const parent = /<parent>([\s\S]*?)<\/parent>/.exec(text)?.[1];
    if (parent !== undefined) {
      const name = tag(parent, 'artifactId') ?? '';
      const group = tag(parent, 'groupId') ?? '';
      const above = byName.get(name) ?? parentByPath(dir, parent, name);
      if (above !== undefined) visit(above, true);
      else if (!PLAIN_PARENTS.test(group)) unseen ??= `its parent ${group}:${name}`;
    }
    const own = text.replace(/<(dependencyManagement|build|reporting)>[\s\S]*?<\/\1>/g, '');
    for (const [, block = ''] of own.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
      if (tag(block, 'scope') === 'test') continue;
      const groups = filledIn(tag(block, 'groupId') ?? '', properties);
      const names = filledIn(tag(block, 'artifactId') ?? '', properties);
      if (groups.length === 0 || names.length === 0) {
        unseen ??= `the dependency ${tag(block, 'groupId') ?? ''}:${tag(block, 'artifactId') ?? ''}`;
      }
      if (tag(block, 'scope') === 'system') unseen ??= `the library ${names[0] ?? ''}, a file,`;
      for (const group of groups) {
        for (const name of names) {
          dependencies.set(`${group}:${name}`, { group, name });
          const part = byName.get(name);
          if (part !== undefined) visit(part, false);
        }
      }
    }
  };
  visit(app, false);

  const text = read(app);
  const group =
    ownTag(text, 'groupId') ?? tag(/<parent>([\s\S]*?)<\/parent>/.exec(text)?.[1] ?? '', 'groupId');
  unseen ??= ownLibrary(group, [...dependencies.values()], new Set(byName.keys()));
  return {
    tool: 'maven',
    root,
    app,
    parts: [...used],
    dependencies: [...dependencies.values()],
    files,
    ...(unseen === undefined ? {} : { unseen }),
    war: ownTag(text, 'packaging') === 'war',
  };
}

/** A value with Maven's `${names}` filled in: one for each value they can have, or none at all. */
function filledIn(
  text: string,
  properties: ReadonlyMap<string, ReadonlySet<string>>,
  depth = 0,
): string[] {
  const [whole, name = ''] = /\$\{([^}]*)\}/.exec(text) ?? [];
  if (whole === undefined) return [text];
  if (depth > 5) return [];
  return [...(properties.get(name) ?? [])].flatMap((value) =>
    filledIn(
      text.replace(whole, () => value),
      properties,
      depth + 1,
    ),
  );
}

function parentByPath(dir: string, parent: string, name: string): string | undefined {
  const path = resolve(dir, tag(parent, 'relativePath') ?? '../pom.xml');
  const folder = path.endsWith('.xml') ? dirname(path) : path;
  return ownTag(readXml(join(folder, 'pom.xml')), 'artifactId') === name ? folder : undefined;
}

function readXml(path: string): string {
  return readTextUpTo(path, 1_000_000).replace(/<!--[\s\S]*?-->/g, '');
}

function tag(xml: string, name: string): string | undefined {
  const value = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml)?.[1];
  return value === '' ? undefined : value;
}

/** A tag of the project itself, not of its parent, dependencies or plugins. */
function ownTag(xml: string, name: string): string | undefined {
  return tag(
    xml.replace(
      /<(parent|dependencies|dependencyManagement|build|profiles|reporting|modules)>[\s\S]*?<\/\1>/g,
      '',
    ),
    name,
  );
}

// ---------------------------------------------------------------------------
// Gradle
// ---------------------------------------------------------------------------

/** Kinds of dependency that add something to an app. */
const ADDS = /^(\w*([iI]mplementation|[aA]pi|Only|[cC]ompile|[rR]untime))$/;

/** Kinds of dependency that aren't in the app that is built. */
const NOT_IN_THE_APP =
  /^test|Test[A-Z]|Test$|^(developmentOnly|testAndDevelopmentOnly|annotationProcessor|kapt|ksp|checkstyle|spotbugs|pmd|errorprone|classpath|liquibaseRuntime|jooqGenerator|flywayMigration|asciidoctor\w*)$/;

function readGradle(app: string): SpringBuild {
  const root = [app, ...foldersAbove(app)].find((dir) => gradleSettings(dir) !== undefined);
  const top = root ?? app;
  const atTop = withoutComments(readText(join(top, gradleSettings(top) ?? 'settings.gradle')));
  const { catalog, names: catalogs, unread } = readCatalogs(top, atTop);
  const files: { path: string; text: string }[] = [];
  const add = (path: string): string => {
    const known = files.find((file) => file.path === path);
    if (known !== undefined) return known.text;
    const text = withoutComments(readText(path));
    if (text !== '') files.push({ path, text });
    return text;
  };
  // What every part gets: the top's own file, and scripts and plugins the build brings along.
  const shared = [
    ...['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].map((name) =>
      join(top, name),
    ),
  ].map(add);
  // The builds that this one takes its own plugins from.
  const included = [...atTop.matchAll(/\bincludeBuild\s*\(?\s*["']([^"']+)["']/g)].map(
    ([, path = '']) => path,
  );
  const logic = [...new Set(['gradle', 'buildSrc', 'build-logic', 'buildLogic', ...included])]
    .map((name) => join(top, name))
    .flatMap((dir) => scriptsBelow(dir))
    .map((path) => ({ path, text: add(path) }));

  const dependencies = new Map<string, Dependency>();
  // A part can be in another folder than its name says: project(":web").projectDir = file("apps/web").
  const moved = new Map(
    [
      ...atTop.matchAll(
        /project\(\s*["']:([^"']+)["']\s*\)\s*\.\s*projectDir\s*=\s*(?:new\s+File|file)\([^"'\n]*["'](?:\$\{?\w+\}?\/)?([^"'$]+)["']/gi,
      ),
    ].map(([, name = '', path = '']) => [name, path.replace(/^\/+/, '')]),
  );
  const used = new Set<string>();
  const known = new Set<string>();
  let unseen = unread;
  for (const path of included) {
    if (!existsSync(join(top, path))) unseen ??= `the build ${path}`;
  }
  const fromCatalog = (alias: string, builds: boolean): void => {
    const plain = plainAlias(alias);
    if (/^(versions|plugins)\./.test(plain)) return;
    const found = catalog.get(plain);
    if (found === undefined && !builds) unseen ??= `the dependency ${alias} of a version catalog`;
    for (const one of found ?? []) dependencies.set(`${one.group}:${one.name}`, one);
  };
  const accessor = new RegExp(String.raw`\b(?:${catalogs.join('|')})\.([a-zA-Z][\w.]*)`, 'g');
  /** `builds` says it is a script that builds the build, whose own dependencies aren't the app's. */
  const take = (text: string, dir: string, builds = false): void => {
    for (const [, how = '', name] of text.matchAll(
      /\bfind(Library|Bundle)\s*\(\s*(?:["']([\w.-]+)["'])?/g,
    )) {
      if (name === undefined) unseen ??= 'a dependency that a build script looks up';
      else fromCatalog(how === 'Bundle' ? `bundles.${name}` : name, builds);
    }
    // Also in the middle of a line, or as `dependencies.add("implementation", …)`.
    for (const [, kind = '', group = '', name = ''] of text.matchAll(
      /\b(\w+)["']?\s*[(,]?\s*["']([\w.-]+):([\w.-]+)(?::[^"']*)?["']/g,
    )) {
      if (ADDS.test(kind) && !NOT_IN_THE_APP.test(kind)) {
        dependencies.set(`${group}:${name}`, { group, name });
      }
    }
    // A name put together while the build runs: "org.springframework.boot:spring-boot-starter-$it".
    const made =
      /["']((?:[\w.-]*\$[^"'\s:]*:[\w.${}-]+|[\w-]+\.[\w.-]+:[\w.-]*\$)[^"'\s]*)["']/.exec(
        text,
      )?.[1] ?? /\badd\(\s*["']\w+["']\s*,\s*([a-zA-Z]\w*)\s*\)/.exec(text)?.[1];
    if (!builds && made !== undefined) unseen ??= `the dependency ${made}`;
    for (const line of dependencyLines(text)) {
      const kind = /^\s*(?:add\(\s*)?["']?(\w+)/.exec(line)?.[1] ?? '';
      if (NOT_IN_THE_APP.test(kind)) continue;
      if (!builds && unknownDependency(line, dir, accessor)) {
        unseen ??= `the dependency in "${line.trim().slice(0, 80)}"`;
      }
      for (const [, group = '', name = ''] of line.matchAll(
        /["']([\w.-]+):([\w.-]+)(?::[^"']*)?["']/g,
      )) {
        dependencies.set(`${group}:${name}`, { group, name });
      }
      const map = /\bgroup\s*[:=]\s*["']([\w.-]+)["']\s*,\s*name\s*[:=]\s*["']([\w.-]+)["']/.exec(
        line,
      );
      if (map !== null) {
        const [, group = '', name = ''] = map;
        dependencies.set(`${group}:${name}`, { group, name });
      }
      if (
        /^\s*(\w*([iI]mplementation|[aA]pi|[cC]ompile|[rR]untime|Only)|["']\w+["']|add)\b/.test(
          line,
        )
      ) {
        for (const [, alias = ''] of line.matchAll(accessor)) fromCatalog(alias, builds);
      }
      for (const [, path = ''] of line.matchAll(
        /\bproject\(\s*(?:path\s*[:=]\s*)?["']:([^"']+)["']/g,
      )) {
        part(join(top, moved.get(path) ?? path.replaceAll(':', '/')), path);
      }
      for (const [, path = ''] of line.matchAll(/\bprojects\.([\w.]+)/g)) {
        const wanted = plainAlias(path.replace(/\.dependencyProject$/, ''));
        const found = partsBelow(top).find(
          (dir) => plainAlias(relative(top, dir).replaceAll(/[/\\]/g, '.')) === wanted,
        );
        if (found === undefined) unseen ??= `the project ${path}`;
        else part(found, path);
      }
    }
    if (/\bapply\s*\(?\s*from\s*[:=]\s*["']?https?:/.test(text)) {
      unseen ??= 'a build script from the internet';
    }
    for (const [, path = ''] of text.matchAll(
      /\bapply\s*\(?\s*from\s*[:=]\s*["']([^"'$:]+)["']/g,
    )) {
      const file = [join(dir, path), join(top, path)].find((name) => existsSync(name));
      if (file !== undefined && !files.some((read) => read.path === file))
        take(add(file), dirname(file));
    }
  };
  const part = (dir: string, shown: string): void => {
    if (used.has(dir)) return;
    const file = BUILD_FILES.slice(1).find((name) => existsSync(join(dir, name)));
    if (file === undefined && !existsSync(join(dir, 'src/main'))) {
      unseen ??= `the project ${shown}`;
      return;
    }
    used.add(dir);
    known.add(basename(dir));
    if (file !== undefined) take(add(join(dir, file)), dir);
  };
  part(app, relative(top, app));
  for (const text of shared) take(text, top);
  for (const { path, text } of logic) take(text, top, /(^|[/\\])build\.gradle(\.kts)?$/.test(path));

  const text = files.map((file) => file.text).join('\n');
  const group = /^\s*(?:project\.)?group\s*=?\s*["']([\w.-]+)["']/m.exec(text)?.[1];
  unseen ??= ownLibrary(group, [...dependencies.values()], known);
  unseen ??= unknownPlugin(files, group, readPlugins(top));
  const own = add(join(app, buildFile(app) ?? 'build.gradle'));
  // `rootProject.children.each { it.name = "app-${it.name}" }`: a project's name isn't its folder's.
  const renamed =
    /^the (project|library) /.test(unseen ?? '') &&
    /\.name\s*=(?!=)/.test(atTop.replace(/\brootProject\.name\b/g, ''));
  const project = [...moved].find(([, path]) => join(top, path) === app)?.[0];
  return {
    tool: 'gradle',
    root: top,
    app,
    ...(project === undefined ? {} : { project }),
    parts: [...used],
    dependencies: [...dependencies.values()],
    files,
    ...(unseen === undefined ? {} : { unseen }),
    ...(renamed ? { renamed } : {}),
    war: /^\s*(?:id\s*\(?\s*["']war["']|war\s*$|`war`|apply\s*\(?\s*plugin\s*[:=]\s*["']war["'])/m.test(
      own,
    ),
  };
}

/** The lines of a script that add something: `implementation("a:b:1")`, also over several lines. */
function dependencyLines(text: string): string[] {
  return text
    .replace(/\(\s*\n\s*/g, '(')
    .replace(/,\s*\n\s*/g, ', ')
    .split('\n')
    .filter((line) => /^\s*(?:add\(\s*)?["']?\w+["']?\s*[(\s,]/.test(line));
}

/** A line that adds something to the app without saying what: a variable, or a file. */
function unknownDependency(line: string, dir: string, accessor: RegExp): boolean {
  const [, rest = ''] =
    /^\s*(?:add\(\s*)?["']?(?:\w*[iI]mplementation|\w*[aA]pi|(?:provided)?[cC]ompile|(?:provided)?[rR]untime|\w*(?:runtime|compile|Runtime|Compile)Only)["']?\s*[(\s,]\s*(.*)$/.exec(
      line,
    ) ?? [];
  if (rest === '' || /^[{=.)]/.test(rest)) return false;
  const files = /\b(?:files|fileTree)\b[^"']*["']([^"']+)["']/.exec(rest)?.[1];
  if (files !== undefined) {
    // Many builds have the line for a `libs` folder without having the folder.
    const path = join(dir, files.replace(/\/\*.*$/, ''));
    return /\.(jar|aar)$/.test(path) || listFiles(path).some((name) => name.endsWith('.jar'));
  }
  const known =
    /["'][\w.-]+:[\w.-]+|\bgroup\s*[:=]\s*["'][\w.-]+["']|\bproject\s*\(|\bprojects\.|\bkotlin\s*\(|\b(platform|enforcedPlatform|gradleApi|localGroovy|gradleKotlinDsl|npm|sourceSets)\b/.test(
      rest,
    );
  return !known && rest.search(accessor) < 0;
}

/** Gradle's own plugins, by their short names. */
const GRADLE_PLUGINS =
  /^(java(-library|-platform|-test-fixtures|-gradle-plugin)?|application|war|ear|groovy(-gradle-plugin)?|scala|antlr|kotlin(-\w+)*|idea|eclipse(-wtp)?|jacoco(-report-aggregation)?|test-report-aggregation|jvm-test-suite|checkstyle|pmd|codenarc|distribution|base|maven|maven-publish|ivy-publish|signing|project-reports?|build-dashboard|help-tasks|version-catalog)$/;

/** Public plugins that are common in Spring builds, by the beginning of their names. */
const PUBLIC_PLUGINS = [
  'org.springframework',
  'org.springdoc',
  'io.spring',
  'org.jetbrains',
  'org.gradle',
  'com.gradle',
  'com.gradleup',
  'org.graalvm',
  'org.sonarqube',
  'org.owasp',
  'org.flywaydb',
  'org.liquibase',
  'org.jooq',
  'nu.studer',
  'org.openapi',
  'org.hibernate',
  'org.asciidoctor',
  'org.cyclonedx',
  'org.openrewrite',
  'org.jlleitschuh',
  'org.kordamp',
  'org.ajoberstar',
  'org.siouan',
  'org.barfuin',
  'org.unbroken-dome',
  'org.aspectj',
  'com.google',
  'com.diffplug',
  'com.github',
  'com.gorylenko',
  'com.netflix',
  'com.bmuschko',
  'com.palantir',
  'com.autonomousapps',
  'com.avast',
  'com.vaadin',
  'com.apollographql',
  'com.expediagroup',
  'com.adarshr',
  'com.jfrog',
  'io.franzbecker',
  'io.freefair',
  'io.gatling',
  'io.github',
  'io.gitlab',
  'io.sentry',
  'io.swagger',
  'io.snyk',
  'net.ltgt',
  'net.researchgate',
  'me.champeau',
  'me.qoomon',
  'info.solidsoft',
  'dev.detekt',
  'gg.jte',
  'de.undercouch',
  'de.thetaphi',
  'se.patrikerdes',
  'nebula',
];

/**
 * A plugin of the company's own can add libraries and settings to the app. One that's in the
 * repository was read with the other scripts.
 */
function unknownPlugin(
  files: readonly { readonly path: string; readonly text: string }[],
  group: string | undefined,
  aliases: ReadonlyMap<string, string>,
): string | undefined {
  const here = new Set(
    files.flatMap(({ path, text }) => [
      basename(path).replace(/\.(gradle\.kts|gradle)$/, ''),
      ...[...text.matchAll(/\bid\s*(?:=|\.set\s*\()\s*["']([\w.-]+)["']/g)].map(
        ([, id = '']) => id,
      ),
      // gradlePlugin { plugins { register("shop.spring") { … } } }
      ...[...text.matchAll(/\b(?:register|create)\s*\(\s*["']([\w.-]+)["']/g)].map(
        ([, id = '']) => id,
      ),
    ]),
  );
  const own = (group ?? '').split('.').slice(0, 2).join('.');
  for (const { text } of files) {
    const ids = [
      ...text.matchAll(/^[^\n=]*\bid\s*\(?\s*["']([\w.-]+)["']/gm),
      ...text.matchAll(/\bapply\s*\(?\s*plugin\s*[:=]\s*["']([\w.-]+)["']/g),
      ...text.matchAll(/\b(?:plugins|pluginManager)\s*\.\s*apply\s*\(\s*["']([\w.-]+)["']/g),
    ].map(([, id = '']) => id);
    for (const [, alias = ''] of text.matchAll(/\balias\s*\(?\s*\w+\.plugins\.([\w.]+)/g)) {
      const id = aliases.get(plainAlias(alias));
      if (id === undefined) return `the plugin ${alias} of a version catalog`;
      ids.push(id);
    }
    for (const id of ids) {
      if (here.has(id) || [...here].some((name) => id.endsWith(`.${name}`))) continue;
      const company =
        own.includes('.') && own !== 'org.springframework' && `${id}.`.startsWith(`${own}.`);
      const known =
        GRADLE_PLUGINS.test(id) || PUBLIC_PLUGINS.some((name) => `${id}.`.startsWith(`${name}.`));
      if (company || !known) return `the Gradle plugin ${id}`;
    }
  }
  return undefined;
}

function scriptsBelow(dir: string, depth = 0): string[] {
  if (depth > 6 || /[/\\](build|wrapper)$/.test(dir)) return [];
  return [
    ...listFiles(dir)
      .filter(
        (name) =>
          /\.(gradle|gradle\.kts)$/.test(name) || (depth > 0 && /\.(groovy|kt|java)$/.test(name)),
      )
      .map((name) => join(dir, name)),
    ...listDirs(dir).flatMap((name) => scriptsBelow(join(dir, name), depth + 1)),
  ];
}

/**
 * The build's version catalogs: `libs` from gradle/libs.versions.toml, and those that the settings
 * add from a file. One from a server can't be read, nor one that is written out in the settings.
 */
function readCatalogs(
  root: string,
  settings: string,
): {
  readonly catalog: ReadonlyMap<string, readonly Dependency[]>;
  readonly names: readonly string[];
  readonly unread?: string;
} {
  const catalog = readCatalog(join(root, 'gradle/libs.versions.toml'));
  const names = ['libs'];
  let unread: string | undefined;
  const added = /\bversionCatalogs\s*\{([\s\S]*)/.exec(settings)?.[1] ?? '';
  for (const [, given, name = given ?? '', inside = ''] of added.matchAll(
    /(?:\b(?:create|register|named)\s*\(\s*["'](\w+)["']\s*\)|\b(\w+))\s*\{([^{}]*)/g,
  )) {
    if (!/\b(from|library|bundle)\s*\(?/.test(inside)) continue;
    names.push(name);
    const file = /\bfrom\s*\(?\s*(?:\w+\.)*files\s*\(\s*["']([^"'$]+)["']/.exec(inside)?.[1];
    if (file === undefined || !existsSync(join(root, file))) {
      unread ??= `the version catalog ${name}`;
      continue;
    }
    for (const [alias, found] of readCatalog(join(root, file))) {
      catalog.set(alias, [...(catalog.get(alias) ?? []), ...found]);
    }
  }
  return { catalog, names, ...(unread === undefined ? {} : { unread }) };
}

/** The plugins of the version catalog: each alias and its id. */
function readPlugins(root: string): Map<string, string> {
  const text = readText(join(root, 'gradle/libs.versions.toml')).replace(/^\s*#.*$/gm, '');
  const section = /^\[plugins\]([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(text)?.[1] ?? '';
  return new Map(
    [
      ...section.matchAll(
        /^\s*["']?([\w.-]+)["']?\s*=\s*(?:\{[^\n]*?\bid\s*=\s*)?["']([\w.-]+)[:"']/gm,
      ),
    ].map(([, alias = '', id = '']) => [plainAlias(alias), id]),
  );
}

/** A version catalog: each alias (`spring.boot.starter.web`) and what it stands for. */
function readCatalog(path: string): Map<string, Dependency[]> {
  const text = readText(path).replace(/^\s*#.*$/gm, '');
  const found = new Map<string, Dependency[]>();
  const section = (name: string): string =>
    new RegExp(`^\\[${name}\\]([\\s\\S]*?)(?=^\\[|$(?![\\s\\S]))`, 'm').exec(text)?.[1] ?? '';
  for (const [, alias = '', value = ''] of section('libraries').matchAll(
    /^\s*["']?([\w.-]+)["']?\s*=\s*(.+)$/gm,
  )) {
    const [, group, name] =
      /module\s*=\s*["']([\w.-]+):([\w.-]+)["']/.exec(value) ??
      /^["']([\w.-]+):([\w.-]+)/.exec(value) ??
      /group\s*=\s*["']([\w.-]+)["'].*?name\s*=\s*["']([\w.-]+)["']/.exec(value) ??
      [];
    if (group !== undefined && name !== undefined) found.set(plainAlias(alias), [{ group, name }]);
  }
  for (const [, alias = '', list = ''] of section('bundles').matchAll(
    /^\s*["']?([\w.-]+)["']?\s*=\s*\[([^\]]*)\]/gm,
  )) {
    found.set(
      `bundles.${plainAlias(alias)}`,
      [...list.matchAll(/["']([\w.-]+)["']/g)].flatMap(
        (match) => found.get(plainAlias(match[1] ?? '')) ?? [],
      ),
    );
  }
  return found;
}

/** `spring-boot_web` and `springBoot.web` are the same alias to Gradle's accessors. */
function plainAlias(alias: string): string {
  return alias
    .replace(/\.get\w*$/, '')
    .replace(/[-_.]/g, '.')
    .replace(/([a-z\d])([A-Z])/g, '$1.$2')
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// Both
// ---------------------------------------------------------------------------

/**
 * A library of the app's own organisation that isn't in this repository: it could set up a
 * database by itself, and nobody could tell from here.
 */
function ownLibrary(
  group: string | undefined,
  dependencies: readonly Dependency[],
  parts: ReadonlySet<string>,
): string | undefined {
  const words = (group ?? '').split('.');
  // com.github.someone and org.apache.project: the third word is the organisation.
  const own = words.slice(
    0,
    /^((com|io)\.(github|gitlab)|org\.(apache|eclipse))\./.test(`${group ?? ''}.`) ? 3 : 2,
  );
  if (own.length < 2 || own.join('.') === 'org.springframework') return undefined;
  const found = dependencies.find(
    (one) => `${one.group}.`.startsWith(`${own.join('.')}.`) && !parts.has(one.name),
  );
  return found === undefined ? undefined : `the library ${found.group}:${found.name}`;
}

/** The folders above, up to the repository's. */
function foldersAbove(dir: string): string[] {
  const found: string[] = [];
  for (let at = dir; !existsSync(join(at, '.git')) && dirname(at) !== at;) {
    at = dirname(at);
    found.push(at);
  }
  return found;
}

export function isExecutable(path: string): boolean {
  try {
    return (statSync(path).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** More files than this, or a file bigger than this, and pairrun doesn't say it has read the code. */
const MAX_FILES = 6000;
const MAX_SIZE = 1_000_000;

/** The code of one part of the build, and whether that is all of it. */
export function sourceFilesOf(part: string): {
  readonly files: readonly string[];
  readonly all: boolean;
} {
  const files: string[] = [];
  let all = true;
  const walk = (dir: string, depth: number): void => {
    if (depth > 25 || files.length > MAX_FILES) {
      all = false;
      return;
    }
    for (const name of listFiles(dir)) {
      if (/\.(java|kt|groovy|scala)$/.test(name)) files.push(join(dir, name));
    }
    for (const name of listDirs(dir)) walk(join(dir, name), depth + 1);
  };
  for (const language of ['java', 'kotlin', 'groovy', 'scala'])
    walk(join(part, 'src/main', language), 0);
  return { files, all };
}

/** A source file without its comments; undefined when it's too big to read. */
export function readSource(path: string): string | undefined {
  try {
    if (statSync(path).size > MAX_SIZE) return undefined;
  } catch {
    return undefined;
  }
  return withoutComments(readTextUpTo(path, MAX_SIZE));
}

/** Java, Kotlin or Gradle code without its comments. A `//` in a string stays. */
export function withoutComments(code: string): string {
  return code.replace(
    /("""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\/|\/\/.*$/gm,
    (_, text: string | undefined) => text ?? ' ',
  );
}
