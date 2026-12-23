/** What a Compose service runs: its own command, or the Dockerfile's (spec §13 M36). */

import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { isRecord, readText } from './files.js';
import { insideFolder } from './node-files.js';

export interface ContainerCommands {
  /** The folder on this machine that is the app's folder in the image. */
  readonly dir: string;
  readonly commands: readonly { readonly from: string; readonly text: string }[];
  /** Variables the Dockerfile sets; the Compose file's win over them. */
  readonly env: ReadonlyMap<string, string>;
}

/** Lines of a Dockerfile that work on a database while the image is built. */
const WORKS_ON_A_DATABASE = /\b(psql|mysql|mongosh?|migrat\w*|seed\w*|db:\w+|db\s+push)\b/i;

export function containerCommands(
  composePath: string,
  service: Readonly<Record<string, unknown>>,
): ContainerCommands {
  const build = service['build'];
  const context = isRecord(build) ? build['context'] : build;
  const dir = resolve(dirname(composePath), typeof context === 'string' ? context : '.');
  const named = isRecord(build) ? build['dockerfile'] : undefined;
  const path = resolve(dir, typeof named === 'string' ? named : 'Dockerfile');
  const inline = isRecord(build) ? build['dockerfile_inline'] : undefined;
  const target = isRecord(build) ? build['target'] : undefined;
  const lines = instructions(typeof inline === 'string' ? inline : readText(path));

  // Up to the end of the stage that is built.
  const from = lines.findIndex(
    ([word, rest]) =>
      word === 'FROM' &&
      typeof target === 'string' &&
      rest.toLowerCase().endsWith(` as ${target.toLowerCase()}`),
  );
  const next = lines.findIndex(([word], at) => from !== -1 && at > from && word === 'FROM');
  const stage = next === -1 ? lines : lines.slice(0, next);
  const last = (word: string): string | undefined => {
    const rest = stage.findLast(([one]) => one === word)?.[1];
    return rest === undefined ? undefined : asCommand(rest);
  };

  const workdirs = stage
    .filter(([word]) => word === 'WORKDIR')
    .map(([, rest]) => rest.replace(/^["']|["']$|\/$/g, ''))
    .filter((folder) => folder.startsWith('/') && folder !== '');
  const copies = stage.filter(([word]) => word === 'COPY' || word === 'ADD');
  /** A path in the image as the file it was copied from. */
  const here = (command: string): string =>
    command
      .split(/(\s+)/)
      .map((word) => {
        const folder = workdirs.find((one) => word.startsWith(`${one}/`));
        if (folder !== undefined && existsSync(join(dir, word.slice(folder.length)))) {
          return `./${word.slice(folder.length + 1)}`;
        }
        if (!/^[\w./-]+$/.test(word) || word.startsWith('-')) return word;
        if (!isAbsolute(word) && existsSync(resolve(dir, word))) return word;
        const name = basename(word);
        const copied = copies
          .flatMap(([, rest]) => rest.replace(/[[\]",]/g, ' ').split(/\s+/))
          .filter((one) => basename(one) === name)
          .map((one) => insideFolder(dir, one))
          .find((one) => one !== undefined);
        if (copied !== undefined) return `./${relative(dir, copied)}`;
        if (folder !== undefined) return `./${word.slice(folder.length + 1)}`;
        // Never a file of this machine that has the same path.
        return isAbsolute(word) && /\.\w+$/.test(name) ? `./${name}` : word;
      })
      .join('');

  const own = (key: string): string | undefined => {
    const value = service[key];
    if (Array.isArray(value)) return value.map(String).join(' ');
    return typeof value === 'string' ? value : undefined;
  };
  const composeName = basename(composePath);
  const entrypoint = own('entrypoint');
  const started = [entrypoint ?? last('ENTRYPOINT'), own('command')].filter(
    (text) => text !== undefined,
  );
  // The image's own command runs when Compose sets neither.
  if (entrypoint === undefined && own('command') === undefined) {
    started.push(...[last('CMD')].filter((text) => text !== undefined));
  }
  const ofCompose = entrypoint !== undefined || own('command') !== undefined;
  const source = ofCompose ? `${composeName}'s command` : `${basename(path)}'s command`;

  return {
    dir,
    commands: [
      ...stage
        .filter(([word, rest]) => word === 'RUN' && WORKS_ON_A_DATABASE.test(rest))
        .map(([, rest]) => ({ from: basename(path), text: here(asCommand(rest)) })),
      ...started.map((text) => ({ from: source, text: here(text) })),
    ],
    env: new Map(
      stage
        .filter(([word]) => word === 'ENV')
        .flatMap(([, rest]) =>
          rest.includes('=')
            ? [...rest.matchAll(/(\w+)=(?:"([^"]*)"|'([^']*)'|(\S*))/g)].map(
                ([, name = '', double, single, bare]): [string, string] => [
                  name,
                  double ?? single ?? bare ?? '',
                ],
              )
            : [[rest.split(/\s+/)[0] ?? '', rest.replace(/^\S+\s*/, '')] as [string, string]],
        ),
    ),
  };
}

function instructions(text: string): (readonly [word: string, rest: string])[] {
  return text
    .replace(/^\s*#[^\n]*\n?/gm, '')
    .replace(/\\\r?\n/g, ' ')
    .split('\n')
    .map((line) => /^\s*([A-Za-z]+)\s+(.*)$/.exec(line))
    .filter((found) => found !== null)
    .map(([, word = '', rest = '']) => [word.toUpperCase(), rest.trim()] as const);
}

/** `["node", "server.js"]` as `node server.js`. */
function asCommand(rest: string): string {
  const command = rest.replace(/^(--\w+(=\S+)?\s+)+/, '');
  if (!command.startsWith('[')) return command;
  try {
    const words: unknown = JSON.parse(command);
    return Array.isArray(words) ? words.map(String).join(' ') : command;
  } catch {
    return command;
  }
}
