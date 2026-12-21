/**
 * `pairrun dismissals` (spec §13 G7c): how often each kind of problem was
 * dismissed with `/pairrun dismiss` on a repository's recent PRs, read from the
 * data line at the end of pairrun's comments.
 */

import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

import { botLogin, countDismissals, formatDismissalCount, restApi } from '@pairrun/action';

import { ConfigError, EXIT, type CompareIo } from './compare-command.js';

export const DISMISSALS_USAGE = `Usage: pairrun dismissals [options]

Counts, over a repository's recent pull requests, the problems pairrun's
comments showed and how many were dismissed with /pairrun dismiss, by kind
(lcp, n-plus-one, new-error…). Reads GitHub's API with GITHUB_TOKEN or
GH_TOKEN, or the GitHub CLI's login (gh auth token).

Options:
  --repo <owner/name>  the repository (default: this checkout's origin on GitHub)
  --prs <n>            how many of the latest updated PRs to read (default 100)
  --bot-login <user>   the user pairrun comments as, when its workflows use a token
                       of your own (default github-actions[bot])
  --json               print the count as JSON
  -h, --help           show this help`;

export interface DismissalsArgs {
  readonly repo?: string;
  readonly prs: number;
  readonly json: boolean;
  readonly botLogin?: string;
}

export function parseDismissalsArgs(argv: readonly string[]): DismissalsArgs | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        repo: { type: 'string' },
        prs: { type: 'string' },
        'bot-login': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
  const v = parsed.values;
  if (v.help === true) return 'help';
  const prs = v.prs ?? '100';
  if (!/^\d+$/.test(prs) || Number(prs) < 1 || Number(prs) > 3000) {
    throw new ConfigError(`--prs must be a whole number from 1 to 3000; got "${prs}"`);
  }
  if (v.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(v.repo)) {
    throw new ConfigError(`--repo must look like owner/name; got "${v.repo}"`);
  }
  let bot: string | undefined;
  try {
    bot = botLogin(v['bot-login']);
  } catch (error) {
    throw new ConfigError(`--${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    ...(v.repo === undefined ? {} : { repo: v.repo }),
    ...(bot === undefined ? {} : { botLogin: bot }),
    prs: Number(prs),
    json: v.json === true,
  };
}

export interface DismissalsIo extends CompareIo {
  /** Runs a command and returns its output; tests stand in for git and gh. */
  readonly exec?: (file: string, args: readonly string[]) => string;
  readonly fetch?: typeof fetch;
}

export async function runDismissals(args: DismissalsArgs, io: DismissalsIo): Promise<number> {
  const env = io.env ?? process.env;
  const exec =
    io.exec ??
    ((file: string, a: readonly string[]): string =>
      execFileSync(file, [...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const repo = args.repo ?? repoFromOrigin(exec);
  if (repo === undefined) {
    throw new ConfigError("Couldn't tell the repository from git's origin: pass --repo owner/name");
  }
  const token = nonEmpty(env['GITHUB_TOKEN']) ?? nonEmpty(env['GH_TOKEN']) ?? ghToken(exec);
  if (token === undefined) {
    throw new ConfigError(
      'pairrun dismissals reads GitHub: set GITHUB_TOKEN (or GH_TOKEN), or log in with the GitHub CLI (gh auth login)',
    );
  }
  const api = restApi({
    apiUrl: nonEmpty(env['GITHUB_API_URL']) ?? 'https://api.github.com',
    token,
    repo,
    ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
  });
  const count = await countDismissals(api, {
    repo,
    prs: args.prs,
    ...(args.botLogin === undefined ? {} : { bot: args.botLogin }),
  });
  io.stdout(
    args.json
      ? `${JSON.stringify({ repo, ...count }, null, 2)}\n`
      : formatDismissalCount(count, repo),
  );
  return EXIT.pass;
}

/** `owner/name` from origin's GitHub URL (https or ssh), if it is one. */
export function repoFromOrigin(
  exec: (file: string, args: readonly string[]) => string,
): string | undefined {
  let url: string;
  try {
    url = exec('git', ['remote', 'get-url', 'origin']).trim();
  } catch {
    return undefined;
  }
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return m === null ? undefined : `${m[1] ?? ''}/${m[2] ?? ''}`;
}

function ghToken(exec: (file: string, args: readonly string[]) => string): string | undefined {
  try {
    return nonEmpty(exec('gh', ['auth', 'token']).trim());
  } catch {
    return undefined;
  }
}

function nonEmpty(text: string | undefined): string | undefined {
  return text === undefined || text === '' ? undefined : text;
}
