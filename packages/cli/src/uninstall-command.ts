/**
 * `pairrun uninstall` (spec A10): removes the workflow stubs and pairrun.yml,
 * then takes `pairrun` out of the default branch's required status checks
 * (with `gh`), or says how to. A required check that nothing sets any more
 * would block every PR.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { EXIT } from './compare-command.js';
import {
  BADGE_PATH,
  CALIBRATE_STUB_PATH,
  COMMAND_STUB_PATH,
  MEASURE_STUB_PATH,
  PAGES_STUB_PATH,
  REPORT_STUB_PATH,
  TREND_STUB_PATH,
  WARM_STUB_PATH,
} from './init/templates.js';

export const UNINSTALL_USAGE = `Usage: pairrun uninstall [options]

Removes .github/workflows/pairrun-measure.yml, pairrun-report.yml,
pairrun-calibrate.yml, pairrun-warm.yml, pairrun-command.yml,
pairrun-trend.yml, pairrun-pages.yml, .github/pairrun-badge.json and
pairrun.yml (your flows in perf/ stay). Then removes "pairrun" from the
default branch's required status checks if the GitHub CLI (gh) is logged in,
or tells you where to do it. Commit the removal afterwards.

Options:
  --config <file>  pairrun.yml's path (default: pairrun.yml)
  -y, --yes        don't ask
  -h, --help       show this help`;

export interface UninstallArgs {
  readonly configFile: string;
  readonly yes: boolean;
}

export function parseUninstallArgs(argv: readonly string[]): UninstallArgs | 'help' {
  const { values: v } = parseArgs({
    args: [...argv],
    options: {
      config: { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });
  if (v.help === true) return 'help';
  return { configFile: v.config ?? 'pairrun.yml', yes: v.yes === true };
}

export interface UninstallIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly cwd?: string;
  readonly ask?: (question: string) => Promise<string>;
  /** Runs `gh` with these arguments and returns its output; throws when it fails. */
  readonly gh?: (args: readonly string[]) => string;
}

/** The status check pairrun sets (G1). */
const CHECK = 'pairrun';

export async function runUninstall(args: UninstallArgs, io: UninstallIo): Promise<number> {
  const cwd = resolve(io.cwd ?? process.cwd());
  const root = gitRoot(cwd) ?? cwd;
  const ask = args.yes ? undefined : io.ask;
  const yes = async (question: string): Promise<boolean> => {
    if (ask === undefined) return true;
    const answer = (await ask(`${question} [Y/n] `)).trim().toLowerCase();
    return answer === '' || answer.startsWith('y');
  };

  const files = [
    join(root, MEASURE_STUB_PATH),
    join(root, REPORT_STUB_PATH),
    join(root, CALIBRATE_STUB_PATH),
    join(root, WARM_STUB_PATH),
    join(root, COMMAND_STUB_PATH),
    join(root, TREND_STUB_PATH),
    join(root, PAGES_STUB_PATH),
    join(root, BADGE_PATH),
    resolve(cwd, args.configFile),
  ];
  const present = files.filter((path) => existsSync(path));
  if (present.length === 0) {
    io.stdout('No pairrun files here.\n');
  } else if (await yes(`Remove ${present.map((path) => relative(cwd, path)).join(', ')}?`)) {
    for (const path of present) {
      rmSync(path);
      io.stdout(`  removed  ${relative(cwd, path)}\n`);
    }
  } else {
    io.stdout('Nothing removed.\n');
    return EXIT.pass;
  }

  if (present.includes(join(root, PAGES_STUB_PATH))) {
    io.stdout(
      '  The results page stays online: to take it down, delete its folder on the gh-pages branch (or the branch), or turn it off in Settings → Pages.\n',
    );
  }
  await removeRequiredCheck(io, yes);
  io.stdout('\nCommit the removal. Your flows (perf/) are left in place.\n');
  return EXIT.pass;
}

/** Takes `pairrun` out of the default branch's classic branch protection, if it's there. */
async function removeRequiredCheck(
  io: UninstallIo,
  yes: (question: string) => Promise<boolean>,
): Promise<void> {
  const gh = io.gh ?? runGh;
  const manual =
    'If "pairrun" is a required status check, remove it in Settings → Branches (or Rules → Rulesets), or every PR will wait for it.';
  let repo: string;
  let branch: string;
  try {
    [repo = '', branch = ''] = gh([
      'repo',
      'view',
      '--json',
      'nameWithOwner,defaultBranchRef',
      '--jq',
      '.nameWithOwner + " " + .defaultBranchRef.name',
    ])
      .trim()
      .split(' ');
  } catch {
    io.stdout(`\n${manual}\n`);
    return;
  }
  const path = `repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`;
  let checks: string[];
  try {
    checks = gh(['api', path, '--jq', '[.contexts[], .checks[].context] | unique | .[]'])
      .split('\n')
      .filter((line) => line !== '');
  } catch {
    // No branch protection (404), or no right to read it.
    io.stdout(
      `\n${branch} has no required status checks pairrun can see. If a ruleset requires "pairrun", remove it in Settings → Rules → Rulesets.\n`,
    );
    return;
  }
  if (!checks.includes(CHECK)) {
    io.stdout(`\n"pairrun" isn't a required status check on ${branch}.\n`);
    return;
  }
  if (!(await yes(`Remove "pairrun" from ${branch}'s required status checks on ${repo}?`))) {
    io.stdout(`\n${manual}\n`);
    return;
  }
  try {
    gh(['api', '--method', 'DELETE', `${path}/contexts`, '-f', `contexts[]=${CHECK}`]);
    io.stdout(`\nRemoved "pairrun" from ${branch}'s required status checks.\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
    io.stdout(`\nCouldn't remove it (${message ?? ''}). ${manual}\n`);
  }
}

function runGh(args: readonly string[]): string {
  return execFileSync('gh', [...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
}

function gitRoot(cwd: string): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}
